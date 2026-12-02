/**
 * paymentIntentResolver.js
 *
 * Fuente única de verdad para resolver si un pago entrante corresponde a:
 * - Renovación de 1 o varias cuentas existentes en Excel (type: 'renewal')
 * - Compra nueva de catálogo (type: 'new_sale')
 * - Carrito mixto: renovación + compra nueva en una misma transferencia
 *
 * Reemplaza las múltiples asignaciones dispersas de `stateData.isRenewal` en index.js.
 */

const { getPlatformPriceFromExcel, findPlatformByName } = require('./billingService');
const { isSamePlatformFamily } = require('./salesRegistryService');
const { getPricingRules, getJsDateFromExcel } = require('./apiService');

function hasExcelAccountIdentity(item) {
    return Boolean(item && (item.rowNumber || item._rowNumber || item.correo || item.Correo));
}

function getItemPlatformName(item) {
    if (!item) return '';
    const rawPlan = item.chosenPlan ? item.chosenPlan.name : (item.plan ? (typeof item.plan === 'string' ? item.plan : (item.plan.name || item.plan.label || '')) : '');
    const base = item.Streaming || item.Plataforma || (item.platform && item.platform.name) || item.name || '';
    return rawPlan && !String(base).toLowerCase().includes(String(rawPlan).toLowerCase())
        ? `${base} ${rawPlan}`.trim()
        : String(base).trim();
}

function findMatchingActiveAccount(platformLabel, activeAccounts = []) {
    if (!platformLabel || !Array.isArray(activeAccounts) || activeAccounts.length === 0) return [];
    const normTarget = String(platformLabel).toLowerCase().trim();
    return activeAccounts.filter(acc => {
        const accPlat = String(acc.Streaming || acc.Plataforma || '').toLowerCase().trim();
        if (!accPlat) return false;
        return accPlat === normTarget || accPlat.includes(normTarget) || normTarget.includes(accPlat) || isSamePlatformFamily(accPlat, normTarget);
    });
}

function getDaysRemainingForAccount(acc) {
    const raw = acc && (acc.deben || acc.Columna4 || acc.vencimiento);
    if (!raw) return null;
    const d = getJsDateFromExcel(raw);
    if (!d || isNaN(d.getTime())) return null;
    return (d.getTime() - Date.now()) / (1000 * 60 * 60 * 24);
}

function buildAccountSubsets(accounts = [], maxPool = 8) {
    const pool = Array.isArray(accounts) ? accounts.slice(0, maxPool) : [];
    const subsets = [];
    const backtrack = (startIdx, current) => {
        if (current.length > 0) subsets.push([...current]);
        for (let i = startIdx; i < pool.length; i++) {
            current.push(pool[i]);
            backtrack(i + 1, current);
            current.pop();
        }
    };
    backtrack(0, []);
    return subsets;
}

function extractMentionedPlatforms(text, platforms = []) {
    if (!text || !Array.isArray(platforms) || platforms.length === 0) return [];
    const rawLower = String(text).toLowerCase();
    const cleanText = rawLower.replace(/[^a-z0-9]/g, '');
    const found = [];
    const seen = new Set();

    for (const p of platforms) {
        if (!p || !p.name) continue;
        const pLower = p.name.toLowerCase();
        const cleanP = pLower.replace(/[^a-z0-9]/g, '');
        if (cleanP.length < 3) continue;

        let matched = cleanText.includes(cleanP);
        if (!matched && cleanP.includes('chatgpt')) {
            matched = rawLower.includes('gpt') || rawLower.includes('chat gpt');
        }
        if (!matched && (cleanP.includes('prime') || cleanP.includes('amazon'))) {
            matched = rawLower.includes('prime') || rawLower.includes('amazon');
        }
        if (!matched && (cleanP.includes('hbo') || cleanP === 'max')) {
            matched = /\b(hbo|max)\b/i.test(rawLower);
        }
        if (!matched && cleanP.includes('disney')) {
            matched = rawLower.includes('disney');
        }
        if (!matched && cleanP.includes('microsoft')) {
            matched = rawLower.includes('office') || rawLower.includes('365');
        }

        if (matched && !seen.has(p.name)) {
            seen.add(p.name);
            found.push(p);
        }
    }
    return found;
}

/**
 * Resuelve de forma centralizada los ítems del pedido y su naturaleza (renovación vs venta nueva)
 * mutando `stateData` de forma consistente.
 */
async function resolvePaymentCartAndIntent({
    stateData,
    userAccounts = [],
    accountsWithPrices = [],
    platforms = [],
    check = {},
    candidateTargetPlatform = null,
    matchedUserAccount = null,
    explicitlyWantsNew = false,
    combinedClientText = '',
    batchText = '',
    history = '',
    userId = ''
}) {
    const historyLower = String(history || '').toLowerCase();
    const amount = Number(check && check.amount) || 0;

    // 0. Limpiar carrito obsoleto si venía de un estado viejo (>4h o main_menu/waiting_human sin filas reales)
    const isStaleState =
        stateData.state === 'waiting_human' ||
        stateData.state === 'main_menu' ||
        (stateData.timestamp && (Date.now() - stateData.timestamp > 4 * 60 * 60 * 1000));

    if (isStaleState && (!Array.isArray(stateData.items) || !stateData.items.some(hasExcelAccountIdentity))) {
        delete stateData.items;
        delete stateData.isRenewal;
        delete stateData.isNewSale;
        delete stateData.total;
    }

    // Detectar múltiples plataformas mencionadas en el lote actual o en el contexto reciente
    const batchMentionedPlatforms = extractMentionedPlatforms(`${candidateTargetPlatform || ''} ${batchText || ''}`, platforms);
    const contextMentionedPlatforms = batchMentionedPlatforms.length > 0
        ? batchMentionedPlatforms
        : extractMentionedPlatforms(`${candidateTargetPlatform || ''} ${combinedClientText || ''}`, platforms);

    // 1. Determinar si el cliente pidió explícitamente un servicio nuevo (o carrito mixto: renovación + plataforma nueva)
    let isNewRequested = false;
    let detectedMixedCombo = null;

    if (userAccounts.length > 0 && amount > 0 && !explicitlyWantsNew) {
        const candidateNewPlats = [];
        const seenNew = new Set();

        for (const p of contextMentionedPlatforms) {
            const activeMatches = findMatchingActiveAccount(p.name, userAccounts);
            const hasActive = Array.isArray(activeMatches) ? activeMatches.length > 0 : Boolean(activeMatches);
            if (!hasActive && !seenNew.has(p.name)) {
                seenNew.add(p.name);
                candidateNewPlats.push(p);
            }
        }

        if (candidateNewPlats.length === 0 && candidateTargetPlatform && !matchedUserAccount) {
            const lowerCand = String(candidateTargetPlatform).toLowerCase().replace(/[^a-z0-9]/g, '');
            const candPlatObj = platforms.find(p => {
                const cleanP = p.name.toLowerCase().replace(/[^a-z0-9]/g, '');
                return lowerCand.includes(cleanP) || cleanP.includes(lowerCand);
            });
            if (candPlatObj) candidateNewPlats.push(candPlatObj);
        }

        if (candidateNewPlats.length > 0) {
            const mentionedActive = accountsWithPrices.filter(acc =>
                contextMentionedPlatforms.some(p => isSamePlatformFamily(acc.Streaming || acc.Plataforma || '', p.name) ||
                    String(acc.Streaming || '').toLowerCase().includes(p.name.toLowerCase()))
            );
            const dueAccounts = accountsWithPrices.filter(acc => {
                const daysRem = getDaysRemainingForAccount(acc);
                return daysRem === null || daysRem <= 15;
            });

            const activeSubsets = [];
            const seenSubsetKeys = new Set();
            const addSubset = (sub) => {
                if (!Array.isArray(sub) || sub.length === 0) return;
                const key = sub.map(a => a.rowNumber || a._rowNumber || `${a.Streaming || ''}:${a.correo || ''}`).sort().join('|');
                if (!seenSubsetKeys.has(key)) {
                    seenSubsetKeys.add(key);
                    activeSubsets.push(sub);
                }
            };

            if (mentionedActive.length > 0) addSubset(mentionedActive);
            if (dueAccounts.length > 0) addSubset(dueAccounts);
            if (accountsWithPrices.length > 1) addSubset(accountsWithPrices);
            const comboSubsets = buildAccountSubsets(dueAccounts.length > 0 ? dueAccounts : accountsWithPrices, 8)
                .sort((a, b) => b.length - a.length);
            comboSubsets.forEach(addSubset);
            accountsWithPrices.forEach(a => addSubset([a]));

            for (const subset of activeSubsets) {
                const activeSum = subset.reduce((s, a) => s + (a.calculatedPrice || 0), 0);

                // Probar con 1 plataforma nueva o con todas las nuevas mencionadas combinadas
                for (const candPlatObj of candidateNewPlats) {
                    const candPlans = candPlatObj.plans && candPlatObj.plans.length > 0
                        ? candPlatObj.plans
                        : [{ name: candPlatObj.name, price: candPlatObj.price }];
                    for (const pl of candPlans) {
                        const newPrice = pl.price || candPlatObj.price || 0;
                        if (!newPrice) continue;
                        const totalItems = subset.length + 1;
                        const rawTotal = activeSum + newPrice;
                        const discTotal = Math.max(0, rawTotal - 1000 * (totalItems - 1));
                        if (Math.abs(amount - discTotal) <= 1000 || Math.abs(amount - rawTotal) <= 1000) {
                            detectedMixedCombo = {
                                activeSubset: subset,
                                newItems: [{ plat: candPlatObj, plan: pl, price: newPrice }]
                            };
                            break;
                        }
                    }
                    if (detectedMixedCombo) break;
                }
                if (detectedMixedCombo) break;

                if (candidateNewPlats.length > 1) {
                    const multiNewItems = candidateNewPlats.map(cp => {
                        const pl = (cp.plans && cp.plans.length > 0) ? cp.plans[0] : { name: cp.name, price: cp.price };
                        return { plat: cp, plan: pl, price: pl.price || cp.price || 0 };
                    }).filter(x => x.price > 0);
                    if (multiNewItems.length > 1) {
                        const newSum = multiNewItems.reduce((s, x) => s + x.price, 0);
                        const totalItems = subset.length + multiNewItems.length;
                        const rawTotal = activeSum + newSum;
                        const discTotal = Math.max(0, rawTotal - 1000 * (totalItems - 1));
                        if (Math.abs(amount - discTotal) <= 1000 || Math.abs(amount - rawTotal) <= 1000) {
                            detectedMixedCombo = { activeSubset: subset, newItems: multiNewItems };
                            break;
                        }
                    }
                }
            }
        }
    }

    if (detectedMixedCombo) {
        isNewRequested = false;
    } else if (stateData.isRenewal === true || stateData.intent === 'renovar') {
        isNewRequested = false;
    } else if (explicitlyWantsNew || stateData.intent === 'comprar') {
        // Si tiene cuenta activa de esa misma plataforma y está vencida/por vencer (<= 10 días), sigue siendo renovación salvo que pida cupo adicional explícito
        if (matchedUserAccount && !explicitlyWantsNew) {
            const daysRem = getDaysRemainingForAccount(matchedUserAccount);
            isNewRequested = daysRem !== null && daysRem > 15;
        } else {
            isNewRequested = true;
        }
    } else if (candidateTargetPlatform && !matchedUserAccount) {
        isNewRequested = true;
        console.log(`[PaymentResolver] 🆕 Plataforma detectada (${candidateTargetPlatform}) no está en sus cuentas activas. Marcado como COMPRA NUEVA.`);
    } else if (userAccounts.length > 0 && !matchedUserAccount && amount > 0) {
        const priceMatchesExisting = accountsWithPrices.some(ap => ap.calculatedPrice === amount);
        if (!priceMatchesExisting) {
            const catalogMatch = platforms.find(p => p.price === amount || (p.plans && p.plans.some(pl => pl.price === amount)));
            if (catalogMatch) {
                isNewRequested = true;
                if (!candidateTargetPlatform) candidateTargetPlatform = catalogMatch.name;
            }
        }
    }

    // 2. Si el carrito está vacío, resolver ítems desde cuentas activas de Excel o catálogo
    if (!Array.isArray(stateData.items) || stateData.items.length === 0) {
        if (detectedMixedCombo) {
            const newPlatNames = detectedMixedCombo.newItems.map(n => n.plat.name).join(', ');
            console.log(`[PaymentResolver] 🎯 Carrito mixto explícito detectado para @${userId}: Renovación (${detectedMixedCombo.activeSubset.map(a => a.Streaming).join(', ')}) + Compra (${newPlatNames})`);
            stateData.items = [
                ...detectedMixedCombo.activeSubset.map(acc => ({ ...acc, isRenewal: true, type: 'renewal' })),
                ...detectedMixedCombo.newItems.map(n => ({
                    Streaming: n.plan.name !== n.plat.name
                        ? `${n.plat.name} - ${n.plan.name}`
                        : n.plat.name,
                    platform: n.plat,
                    chosenPlan: n.plan,
                    price: n.price,
                    isRenewal: false,
                    type: 'new_sale'
                }))
            ];
            stateData.total = amount;
            stateData.durationMonths = 1;
            stateData.isAutoFilled = true;
            stateData.isRenewal = false;
            stateData.hasMixedCart = true;
        }
        // 2.1 Prioridad: Cuentas activas del cliente cuando NO pidió compra nueva
        else if (userAccounts.length > 0 && !isNewRequested) {
            const dateGroups = {};
            accountsWithPrices.forEach(acc => {
                const d = String(acc.deben || acc.vencimiento || '').trim();
                if (!dateGroups[d]) dateGroups[d] = [];
                dateGroups[d].push(acc);
            });

            let matchingSameDateCombo = null;
            for (const d of Object.keys(dateGroups)) {
                const group = dateGroups[d];
                if (group.length > 1) {
                    const baseSum = group.reduce((sum, a) => sum + (a.calculatedPrice || 0), 0);
                    const comboDiscountPrice = Math.max(0, baseSum - 1000 * (group.length - 1));
                    if (amount && (amount === comboDiscountPrice || amount === baseSum)) {
                        matchingSameDateCombo = { items: group, price: amount };
                        break;
                    }
                }
            }

            // También verificar si la suma de TODAS sus cuentas activas o combinaciones de 2, 3 o más cuentas coincide con el monto (en 1 o múltiples meses)
            let matchingAllAccountsCombo = null;
            if (!matchingSameDateCombo && accountsWithPrices.length > 1 && amount > 0) {
                const totalAll = accountsWithPrices.reduce((sum, a) => sum + (a.calculatedPrice || 0), 0);

                for (let m = 1; m <= 12; m++) {
                    const expectedAll = totalAll * m;
                    const expectedAllDisc = Math.max(0, totalAll * m - 1000 * (accountsWithPrices.length - 1) * m);
                    if (Math.abs(amount - expectedAll) <= 1000 || Math.abs(amount - expectedAllDisc) <= 1000) {
                        matchingAllAccountsCombo = { items: accountsWithPrices, price: amount, durationMonths: m };
                        break;
                    }
                }

                if (!matchingAllAccountsCombo) {
                    // Evaluar combinaciones de 2, 3 o más cuentas activas (por 1 mes o múltiples meses)
                    const candidatePool = accountsWithPrices.slice(0, 12);
                    const subsets = [];
                    const buildSubsets = (startIdx, current) => {
                        if (current.length >= 2 && current.length < candidatePool.length) {
                            subsets.push([...current]);
                        }
                        for (let i = startIdx; i < candidatePool.length; i++) {
                            current.push(candidatePool[i]);
                            buildSubsets(i + 1, current);
                            current.pop();
                        }
                    };
                    buildSubsets(0, []);
                    // Priorizar combinaciones más grandes (3+ cuentas antes que pares)
                    subsets.sort((a, b) => b.length - a.length);

                    for (let m = 1; m <= 12 && !matchingAllAccountsCombo; m++) {
                        for (const subset of subsets) {
                            const subSum = subset.reduce((s, a) => s + (a.calculatedPrice || 0), 0);
                            const expectedSub = subSum * m;
                            const expectedSubDisc = Math.max(0, expectedSub - 1000 * (subset.length - 1) * m);
                            if (Math.abs(amount - expectedSub) <= 1000 || Math.abs(amount - expectedSubDisc) <= 1000) {
                                matchingAllAccountsCombo = { items: subset, price: amount, durationMonths: m };
                                break;
                            }
                        }
                    }
                }
            }

            const chosenCombo = matchingSameDateCombo || matchingAllAccountsCombo;
            if (chosenCombo) {
                stateData.items = chosenCombo.items.map(acc => ({ ...acc, isRenewal: true, type: 'renewal' }));
                stateData.total = chosenCombo.price;
                if (chosenCombo.durationMonths && chosenCombo.durationMonths > 1) {
                    stateData.durationMonths = chosenCombo.durationMonths;
                }
                stateData.isRenewal = true;
                stateData.isNewSale = false;
                stateData.isAutoFilled = true;
            } else if (amount && accountsWithPrices.some(ap => ap.calculatedPrice === amount)) {
                const matchingByPrice = accountsWithPrices.filter(ap => ap.calculatedPrice === amount);
                let matchedAcc = null;
                if (matchingByPrice.length > 1) {
                    const textToSearch = `${candidateTargetPlatform || ''} ${batchText || ''} ${historyLower}`.toLowerCase();
                    matchedAcc = matchingByPrice.find(ap => {
                        const plat = String(ap.Streaming || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                        return plat && textToSearch.includes(plat);
                    });
                }
                matchedAcc = matchedAcc || matchingByPrice[0];
                stateData.items = [{ ...matchedAcc, isRenewal: true, type: 'renewal' }];
                stateData.total = amount;
                stateData.isRenewal = true;
                stateData.isNewSale = false;
                stateData.isAutoFilled = true;
            } else if (matchedUserAccount) {
                const accPrice = accountsWithPrices.find(ap => ap.id === matchedUserAccount.id)?.calculatedPrice || amount;
                stateData.items = [{ ...matchedUserAccount, isRenewal: true, type: 'renewal' }];
                stateData.total = amount || accPrice;
                stateData.isRenewal = true;
                stateData.isNewSale = false;
                stateData.isAutoFilled = true;
            } else if (userAccounts.length === 1 && (!amount || Math.abs((accountsWithPrices[0]?.calculatedPrice || 0) - amount) <= 1000)) {
                stateData.items = [{ ...userAccounts[0], isRenewal: true, type: 'renewal' }];
                stateData.total = amount || accountsWithPrices[0]?.calculatedPrice;
                stateData.isRenewal = true;
                stateData.isNewSale = false;
                stateData.isAutoFilled = true;
            }
        }

        // 2.2 Si aún no se resolvió: compra nueva por plataforma objetivo, carrito mixto o multimensual
        if (!Array.isArray(stateData.items) || stateData.items.length === 0) {
            const targetPlatToUse = candidateTargetPlatform || (check && check.inferredPlatform);
            const multiPlats = batchMentionedPlatforms.length > 1
                ? batchMentionedPlatforms
                : (contextMentionedPlatforms.length > 1 ? contextMentionedPlatforms : []);

            if (multiPlats.length > 1 || targetPlatToUse) {
                let matchedPlats = [];
                if (multiPlats.length > 1) {
                    matchedPlats = multiPlats;
                } else {
                    const lowerInferred = String(targetPlatToUse).toLowerCase().replace(/[^a-z0-9]/g, '');
                    matchedPlats = platforms.filter(p => {
                        const cleanPlat = p.name.toLowerCase().replace(/[^a-z0-9]/g, '');
                        return lowerInferred.includes(cleanPlat) || cleanPlat.includes(lowerInferred);
                    });
                }

                let catalogPrice = 0;
                const matchedItems = [];
                const textToSearchPlans = `${targetPlatToUse || ''} ${batchText || ''} ${String(history || '').slice(-1500)}`.toLowerCase();

                for (const plat of matchedPlats) {
                    const existingActiveList = !explicitlyWantsNew ? findMatchingActiveAccount(plat.name, userAccounts) : [];
                    if (Array.isArray(existingActiveList) && existingActiveList.length > 0 && multiPlats.length > 1) {
                        for (const existingActive of existingActiveList) {
                            const activeWithPrice = accountsWithPrices.find(ap => ap.id === existingActive.id || ap.rowNumber === existingActive.rowNumber) || existingActive;
                            const accPrice = activeWithPrice.calculatedPrice || plat.price || 0;
                            catalogPrice += accPrice;
                            matchedItems.push({ ...existingActive, price: accPrice, isRenewal: true, type: 'renewal' });
                        }
                        continue;
                    }

                    let price = plat.price || 0;
                    let planName = plat.name;
                    let chosenPlan = null;
                    if (plat.plans && plat.plans.length > 0) {
                        let specificPlan = matchedPlats.length === 1 ? plat.plans.find(plan => plan.price === amount) : null;
                        if (!specificPlan) {
                            specificPlan = plat.plans.find(plan => {
                                const cleanPlan = plan.name.toLowerCase().replace(/[^a-z0-9]/g, '');
                                return cleanPlan.length >= 3 && textToSearchPlans.includes(cleanPlan);
                            });
                        }
                        if (!specificPlan && amount && matchedPlats.length === 1) {
                            const multipleMatches = plat.plans.filter(plan => plan.price > 0 && amount % plan.price === 0 && amount >= plan.price);
                            if (multipleMatches.length > 0) {
                                specificPlan = multipleMatches.sort((a, b) => b.price - a.price)[0];
                            }
                        }
                        specificPlan = specificPlan || plat.plans[0];
                        chosenPlan = specificPlan;
                        price = specificPlan.price;
                        planName = `${plat.name} - ${specificPlan.name}`;
                    }
                    catalogPrice += price;
                    matchedItems.push({
                        Streaming: planName,
                        platform: { name: plat.name, price },
                        chosenPlan,
                        price,
                        isRenewal: false,
                        type: 'new_sale'
                    });
                }

                // Si el monto pagado supera ampliamente el valor de la(s) plataforma(s) nueva(s) y el cliente tiene cuentas activas/por vencer,
                // armar carrito mixto combinando las cuentas a renovar + la nueva compra.
                if (!explicitlyWantsNew && userAccounts.length > 0 && amount > 0 && catalogPrice > 0 && amount >= catalogPrice * 1.5 && (amount - catalogPrice) >= 5000) {
                    const dueAccounts = accountsWithPrices.filter(acc => {
                        const daysRem = getDaysRemainingForAccount(acc);
                        return daysRem === null || daysRem <= 15;
                    });
                    const renewalPool = dueAccounts.length > 0 ? dueAccounts : accountsWithPrices;
                    const candidateSubsets = buildAccountSubsets(renewalPool, 8).sort((a, b) => b.length - a.length);

                    let matchedRenewalSubset = null;
                    for (const subset of candidateSubsets) {
                        const subSum = subset.reduce((s, a) => s + (a.calculatedPrice || 0), 0);
                        const rawMixedTotal = catalogPrice + subSum;
                        const discMixedTotal = Math.max(0, rawMixedTotal - 1000 * (subset.length + matchedItems.length - 1));
                        if (Math.abs(amount - rawMixedTotal) <= 1000 || Math.abs(amount - discMixedTotal) <= 1000) {
                            matchedRenewalSubset = subset;
                            break;
                        }
                    }

                    if (!matchedRenewalSubset && dueAccounts.length > 0) {
                        const dueSum = dueAccounts.reduce((s, a) => s + (a.calculatedPrice || 0), 0);
                        if (dueSum > 0 && amount >= catalogPrice + dueSum * 0.6) {
                            matchedRenewalSubset = dueAccounts;
                        }
                    }

                    if (matchedRenewalSubset && matchedRenewalSubset.length > 0) {
                        const existingKeys = new Set(matchedItems.map(i => i.rowNumber || i._rowNumber || i.correo).filter(Boolean));
                        const renewalItems = matchedRenewalSubset
                            .filter(acc => {
                                const k = acc.rowNumber || acc._rowNumber || acc.correo;
                                return !k || !existingKeys.has(k);
                            })
                            .map(acc => ({ ...acc, isRenewal: true, type: 'renewal' }));

                        if (renewalItems.length > 0) {
                            console.log(`[PaymentResolver] 🎯 Carrito mixto por excedente de monto ($${amount} vs catálogo $${catalogPrice}) para @${userId}: ${renewalItems.length} renovación(es) + ${matchedItems.length} nueva(s)`);
                            matchedItems.unshift(...renewalItems);
                        }
                    }
                }

                if (matchedItems.length > 1) catalogPrice = Math.max(0, catalogPrice - 1000 * (matchedItems.length - 1));
                stateData.items = matchedItems.length > 0
                    ? matchedItems
                    : [{ Streaming: targetPlatToUse, platform: { name: targetPlatToUse }, price: amount, isRenewal: false, type: 'new_sale' }];
                stateData.total = amount || catalogPrice;
                stateData.isAutoFilled = true;
                const anyRen = stateData.items.some(i => i.isRenewal);
                stateData.isRenewal = anyRen && stateData.items.every(i => i.isRenewal);
                stateData.isNewSale = !anyRen;
                stateData.hasMixedCart = anyRen && !stateData.isRenewal;
            } else if (userAccounts.length === 1 && !isNewRequested) {
                const singlePrice = accountsWithPrices[0]?.calculatedPrice || 14000;
                let mixedMatchedPlat = null;
                const mentionedForMixed = extractMentionedPlatforms(
                    `${candidateTargetPlatform || ''} ${(check && check.inferredPlatform) || ''} ${batchText || ''} ${combinedClientText || ''}`,
                    platforms
                );
                if (amount && amount > singlePrice * 1.3 && mentionedForMixed.length > 0) {
                    for (const plat of mentionedForMixed) {
                        const candidatePlans = plat.plans && plat.plans.length > 0 ? plat.plans : [{ name: plat.name, price: plat.price }];
                        for (const pl of candidatePlans) {
                            const pPrice = pl.price || plat.price;
                            const expCombo = singlePrice + pPrice - 1000;
                            const expReg = singlePrice + pPrice;
                            if (Math.abs(amount - expCombo) <= 1000 || Math.abs(amount - expReg) <= 1000) {
                                mixedMatchedPlat = { plat, plan: pl, price: pPrice };
                                break;
                            }
                        }
                        if (mixedMatchedPlat) break;
                    }
                }

                if (mixedMatchedPlat) {
                    console.log(`[PaymentResolver] 🎯 Carrito mixto detectado para @${userId}: Renovación ${userAccounts[0].Streaming} + Compra ${mixedMatchedPlat.plat.name}`);
                    stateData.items = [
                        { ...userAccounts[0], isRenewal: true, type: 'renewal' },
                        {
                            Streaming: mixedMatchedPlat.plan.name !== mixedMatchedPlat.plat.name
                                ? `${mixedMatchedPlat.plat.name} - ${mixedMatchedPlat.plan.name}`
                                : mixedMatchedPlat.plat.name,
                            platform: mixedMatchedPlat.plat,
                            chosenPlan: mixedMatchedPlat.plan,
                            price: mixedMatchedPlat.price,
                            isRenewal: false,
                            type: 'new_sale'
                        }
                    ];
                    stateData.total = amount;
                    stateData.durationMonths = 1;
                    stateData.isAutoFilled = true;
                    stateData.isRenewal = false;
                    stateData.hasMixedCart = true;
                } else {
                    const activeRules = await getPricingRules();
                    const matchedPlatObj = findPlatformByName(userAccounts[0].Streaming || '', platforms);
                    const tier = matchedPlatObj?.discountTier || 'A';
                    const tierRules = (activeRules && activeRules.durationDiscounts && (activeRules.durationDiscounts[tier] || activeRules.durationDiscounts['A'])) || {};
                    const multiMonths = [12, 6, 4, 3, 2, 1];
                    const detectedMultiMonth = amount ? multiMonths.find(m => {
                        const factor = tierRules[String(m)] ? tierRules[String(m)].factor : 1.0;
                        const discountedPrice = Math.ceil((singlePrice * m * factor) / 1000) * 1000;
                        return Math.abs(singlePrice * m - amount) <= 1000 || Math.abs(discountedPrice - amount) <= 1000;
                    }) : 1;
                    if (!amount || detectedMultiMonth || Math.abs(amount - singlePrice) <= 1000) {
                        stateData.items = [{ ...userAccounts[0], isRenewal: true, type: 'renewal' }];
                        stateData.total = amount || singlePrice;
                        stateData.durationMonths = detectedMultiMonth || 1;
                        stateData.isAutoFilled = true;
                        stateData.isRenewal = true;
                        stateData.isNewSale = false;
                    }
                }
            } else if (userAccounts.length > 1 && !isNewRequested) {
                stateData.items = userAccounts.map(acc => ({ ...acc, isRenewal: true, type: 'renewal' }));
                stateData.total = amount;
                stateData.isAutoFilled = true;
                stateData.isRenewal = true;
                stateData.isNewSale = false;
            }

            // 2.3 Recuperación desde cotización reciente en el historial del chat
            if (!Array.isArray(stateData.items) || stateData.items.length === 0) {
                const quoteMatch = String(history || '').match(/Entendido,\s*buscas:\s*[\r\n]+(?:-\s*([^\r\n:]+):\s*\$?(\d+))/i);
                let recoveredPlat = quoteMatch ? quoteMatch[1].trim() : null;
                if (!recoveredPlat) {
                    const textToSearch = `${combinedClientText} ${history || ''}`.toLowerCase();
                    for (const p of platforms) {
                        const cleanPName = p.name.toLowerCase().replace(/[^a-z0-9]/g, '');
                        const matchesName = cleanPName.length >= 3 && (textToSearch.includes(cleanPName) || (cleanPName.includes('chatgpt') && (textToSearch.includes('gpt') || textToSearch.includes('chat gpt'))));
                        if (matchesName) {
                            const matchesPrice = p.price === amount || (p.plans && p.plans.some(pl => pl.price === amount));
                            if (matchesPrice || !amount) {
                                recoveredPlat = p.name;
                                break;
                            }
                        }
                    }
                }
                if (recoveredPlat) {
                    const lowerRec = recoveredPlat.toLowerCase();
                    const matchedPlat = platforms.find(p => p.name.toLowerCase() === lowerRec || lowerRec.includes(p.name.toLowerCase()) || p.name.toLowerCase().includes(lowerRec));
                    let pPrice = amount || 20000;
                    let pName = recoveredPlat;
                    if (matchedPlat) {
                        pName = matchedPlat.name;
                        pPrice = matchedPlat.price || amount;
                        if (matchedPlat.plans && matchedPlat.plans.length > 0) {
                            const textToSearchPlans = `${matchedPlat.name} ${batchText || ''} ${String(history || '').slice(-1500)}`.toLowerCase();
                            let planMatch = matchedPlat.plans.find(pl => pl.price === amount) ||
                                matchedPlat.plans.find(pl => {
                                    const cleanPlan = pl.name.toLowerCase().replace(/[^a-z0-9]/g, '');
                                    return cleanPlan.length >= 3 && textToSearchPlans.includes(cleanPlan);
                                }) ||
                                matchedPlat.plans[0];
                            pPrice = amount || planMatch.price;
                            pName = `${matchedPlat.name} - ${planMatch.name}`;
                        }
                    }
                    stateData.items = [{
                        Streaming: pName,
                        platform: { name: matchedPlat ? matchedPlat.name : recoveredPlat, price: pPrice },
                        price: pPrice,
                        isRenewal: false,
                        type: 'new_sale'
                    }];
                    stateData.total = pPrice;
                    stateData.isAutoFilled = true;
                }
            }
        }
    }

    // 3. Normalización final ÍTEM POR ÍTEM (evita que una compra nueva pise una renovación o viceversa)
    if (Array.isArray(stateData.items) && stateData.items.length > 0) {
        const usedAccountKeys = new Set();
        stateData.items = stateData.items.map(item => {
            if (!item) return item;
            // Si ya tiene identidad de fila de Excel y no pidió cuenta nueva explícita -> renovación garantizada
            if (hasExcelAccountIdentity(item) && !explicitlyWantsNew) {
                const key = item.rowNumber || item._rowNumber || `${item.Streaming || ''}:${item.correo || item.Correo || ''}`;
                if (key) usedAccountKeys.add(String(key));
                return { ...item, isRenewal: true, type: 'renewal' };
            }
            // Si coincide con una cuenta activa del cliente (vencida o próxima a vencer <= 15 días) y no pidió cuenta nueva explícita -> vincular fila real de Excel como renovación
            if (!explicitlyWantsNew && userAccounts.length > 0 && item.isRenewal !== false) {
                const itemPlat = getItemPlatformName(item);
                const activeMatches = findMatchingActiveAccount(itemPlat, userAccounts);
                const activeMatch = Array.isArray(activeMatches)
                    ? (activeMatches.find(m => {
                        const k = m.rowNumber || m._rowNumber || `${m.Streaming || ''}:${m.correo || m.Correo || ''}`;
                        return !usedAccountKeys.has(String(k));
                    }) || activeMatches[0] || null)
                    : activeMatches;
                if (activeMatch) {
                    const daysRem = getDaysRemainingForAccount(activeMatch);
                    if (daysRem === null || daysRem <= 15 || stateData.isRenewal === true) {
                        const key = activeMatch.rowNumber || activeMatch._rowNumber || `${activeMatch.Streaming || ''}:${activeMatch.correo || activeMatch.Correo || ''}`;
                        if (key) usedAccountKeys.add(String(key));
                        return { ...activeMatch, ...item, rowNumber: activeMatch.rowNumber || activeMatch._rowNumber, correo: activeMatch.correo || activeMatch.Correo, isRenewal: true, type: 'renewal' };
                    }
                }
            }
            // De lo contrario es venta nueva: asegurar precio
            const pName = getItemPlatformName(item);
            const pPrice = item.price || (item.platform && item.platform.price) || (item.plan && item.plan.finalPrice) || (pName ? getPlatformPriceFromExcel(pName, platforms) : 0) || stateData.total || amount || 0;
            return { ...item, price: pPrice, isRenewal: Boolean(item.isRenewal), type: item.isRenewal ? 'renewal' : 'new_sale' };
        });

        const allRenewals = stateData.items.every(i => i && (i.isRenewal === true || i.type === 'renewal'));
        const anyRenewal = stateData.items.some(i => i && (i.isRenewal === true || i.type === 'renewal'));
        stateData.isRenewal = allRenewals;
        stateData.isNewSale = !anyRenewal;
        stateData.hasMixedCart = anyRenewal && !allRenewals;
    }

    return stateData;
}

module.exports = {
    resolvePaymentCartAndIntent,
    hasExcelAccountIdentity,
    findMatchingActiveAccount
};
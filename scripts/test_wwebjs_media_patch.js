const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const wwebjsRoot = fs.existsSync('/root/whatbot/node_modules/whatsapp-web.js')
    ? '/root/whatbot/node_modules/whatsapp-web.js'
    : path.join(rootDir, 'node_modules', 'whatsapp-web.js');

const utilsPath = path.join(wwebjsRoot, 'src/util/Injected/Utils.js');

async function runTests() {
    console.log('1️⃣ Probando idempotencia de patch_wwebjs.js...');
    execFileSync(process.execPath, [path.join(rootDir, 'patch_wwebjs.js')], { stdio: 'pipe' });
    const afterFirst = fs.readFileSync(utilsPath, 'utf8');
    execFileSync(process.execPath, [path.join(rootDir, 'patch_wwebjs.js')], { stdio: 'pipe' });
    const afterSecond = fs.readFileSync(utilsPath, 'utf8');

    assert.strictEqual(afterFirst, afterSecond, 'patch_wwebjs.js debe ser idempotente en Utils.js');
    assert(afterSecond.includes('safeMediaFields'), 'Utils.js debe contener el sanitizador safeMediaFields');
    assert(afterSecond.includes('__whatbotSendSeenPatched'), 'Utils.js debe contener el wrapper defensivo de sendSeen');

    // Verificar sintaxis JS válida en archivos parchados
    for (const rel of [
        'src/util/Injected/Utils.js',
        'src/util/Injected/AuthStore/AuthStore.js',
        'src/Client.js',
        'src/structures/Message.js'
    ]) {
        const full = path.join(wwebjsRoot, rel);
        if (fs.existsSync(full)) {
            new vm.Script(fs.readFileSync(full, 'utf8'), { filename: full });
        }
    }
    console.log('   ✅ Idempotencia y sintaxis de archivos parchados OK.');

    console.log('2️⃣ Reproduciendo fallo original (__x_id / id: undefined) sin sanitización...');
    const newMsgKey = { _serialized: 'true_573108144581@c.us_TEST123', id: 'TEST123' };
    const buggyMediaModel = {
        id: undefined,
        __x_id: undefined,
        __x_mimetype: 'audio/ogg',
        _events: {},
        parent: {},
        collection: {},
        mimetype: 'audio/ogg; codecs=opus',
        type: 'ptt',
        filehash: 'hash_ptt_1',
        mediaKey: 'mk_ptt_1',
        preview: '',
        toJSON() {
            return {
                id: undefined,
                mimetype: 'audio/ogg; codecs=opus',
                type: 'ptt',
                filehash: 'hash_ptt_1',
                mediaKey: 'mk_ptt_1'
            };
        }
    };

    const unpatchedPayload = {
        id: newMsgKey,
        type: 'chat',
        ...buggyMediaModel,
        ...buggyMediaModel.toJSON()
    };
    const memoizerCheck = (msg) => {
        if (!msg || !msg.id || '__x_id' in msg) {
            throw new Error("Data passed to getter must include an id property (it's how we memoize) but got undefined");
        }
    };
    assert.throws(
        () => memoizerCheck(unpatchedPayload),
        /Data passed to getter must include an id property/,
        'El spread sin parchar debe reproducir la corrupción de id / __x_id'
    );
    console.log('   ✅ Bug original reproducido fielmente en prueba negativa.');

    console.log('3️⃣ Probando LoadUtils real parchado (PTT audio, imagen con caption y sendSeen defensivo)...');
    const { LoadUtils } = require(utilsPath);
    const prevWindow = global.window;
    const sentPayloads = [];

    try {
        const mockWindow = {
            crypto: {
                getRandomValues: (arr) => arr.fill(7)
            },
            Store: {
                ChatGetters: {
                    getIsNewsletter: () => false,
                    getIsBroadcast: () => false
                },
                MsgKey: {
                    newId: async () => 'TEST_NEW_ID_999',
                    fromString: (s) => ({ _serialized: s })
                },
                EphemeralFields: {
                    getEphemeralFields: () => ({ ephemeralDuration: 0 })
                },
                User: {
                    getMaybeMeLidUser: () => '111222333@lid',
                    getMaybeMePnUser: () => '573223773972@c.us'
                },
                Msg: {
                    get: () => null
                },
                WAWebStreamModel: {
                    Stream: {
                        markAvailable: () => {},
                        markUnavailable: () => {}
                    }
                },
                SendSeen: {
                    sendSeen: async () => {
                        throw new Error("Data passed to getter must include an id property (it's how we memoize) but got undefined");
                    }
                },
                SendMessage: {
                    addAndSendMsgToChat: (chat, message) => {
                        memoizerCheck(message);
                        sentPayloads.push(message);
                        return [Promise.resolve(message), Promise.resolve({ ack: 1 })];
                    }
                }
            }
        };

        // Registrar constructor MsgKey sobre Mock
        const MsgKeyCtor = function (opts) {
            return { ...opts, _serialized: `true_${opts.to._serialized}_${opts.id}` };
        };
        MsgKeyCtor.newId = mockWindow.Store.MsgKey.newId;
        MsgKeyCtor.fromString = mockWindow.Store.MsgKey.fromString;
        mockWindow.Store.MsgKey = MsgKeyCtor;

        global.window = mockWindow;
        LoadUtils();

        let nextMediaToReturn = null;
        mockWindow.WWebJS.processMediaData = async () => nextMediaToReturn;
        mockWindow.WWebJS.getChat = async (chatId) => ({
            id: { _serialized: chatId, isLid: () => false, isGroup: () => false, isStatus: () => false }
        });

        // Caso A: Nota de voz PTT con propiedades internas corruptas
        nextMediaToReturn = buggyMediaModel;
        const mockChat = {
            id: { _serialized: '573108144581@c.us', isLid: () => false, isGroup: () => false, isStatus: () => false }
        };
        const pttMsg = await mockWindow.WWebJS.sendMessage(mockChat, '', {
            media: { mimetype: 'audio/ogg; codecs=opus', data: 'AAAA' },
            sendAudioAsVoice: true,
            sendSeen: false
        });
        assert(pttMsg && pttMsg.id && pttMsg.id.id === 'TEST_NEW_ID_999', 'El mensaje PTT debe conservar newMsgKey en id');
        assert.strictEqual(pttMsg.type, 'ptt');
        assert.strictEqual(pttMsg.mimetype, 'audio/ogg; codecs=opus');
        assert.strictEqual(pttMsg.filehash, 'hash_ptt_1');
        assert.strictEqual(pttMsg.mediaKey, 'mk_ptt_1');
        assert.strictEqual('__x_id' in pttMsg, false, 'No debe existir __x_id en el payload');
        assert.strictEqual(Object.keys(pttMsg).some(k => k.startsWith('__x_') || k === '_events' || k === 'parent' || k === 'collection'), false);

        // Caso B: Imagen con caption
        nextMediaToReturn = {
            id: undefined,
            __x_id: undefined,
            __x_raw: 'secret',
            mimetype: 'image/jpeg',
            type: 'image',
            filehash: 'hash_img_1',
            mediaKey: 'mk_img_1',
            preview: 'thumb',
            toJSON: () => ({ id: undefined, mimetype: 'image/jpeg', type: 'image', filehash: 'hash_img_1', mediaKey: 'mk_img_1' })
        };
        const imgMsg = await mockWindow.WWebJS.sendMessage(mockChat, '', {
            media: { mimetype: 'image/jpeg', data: 'BBBB' },
            caption: 'Te entiendo. El pago es contraentrega.',
            sendSeen: false
        });
        assert(imgMsg && imgMsg.id && imgMsg.id.id === 'TEST_NEW_ID_999');
        assert.strictEqual(imgMsg.type, 'image');
        assert.strictEqual(imgMsg.caption, 'Te entiendo. El pago es contraentrega.');
        assert.strictEqual('__x_id' in imgMsg, false);

        // Caso C: sendSeen defensivo no debe explotar cuando Store.SendSeen falla
        const seenOk = await mockWindow.WWebJS.sendSeen('573108144581@c.us');
        assert.strictEqual(seenOk, false, 'sendSeen debe retornar false de forma segura ante errores internos');
        console.log('   ✅ Envío PTT, envío de imagen con caption y sendSeen defensivo OK.');
    } finally {
        global.window = prevWindow;
    }

    console.log('4️⃣ Probando saasBotManager.js (sintaxis, handoff y contexto de historial)...');
    const mgr = require(path.join(rootDir, 'services/saasBotManager'));
    assert.strictEqual(mgr.detectExplicitHumanHandoffRequest('Prefiero que me atienda una persona, por favor'), true);
    assert.strictEqual(mgr.detectExplicitHumanHandoffRequest('¿Cómo se prepara el producto?'), false);
    const hist = mgr.buildRichAudioHistorySummary(
        [{ id: 27, title: '27 Ubicación', duration_sec: 8, trigger_description: 'Explica ciudad de despacho y pregunta si desea pedir.' }],
        'audio_and_text',
        'Te entiendo. El pago es contraentrega.',
        'Cliente pregunta ubicación'
    );
    assert(hist.includes('IDs: 27') && hist.includes('Contexto/Pregunta:'));
    const textOnlyHist = mgr.buildRichAudioHistorySummary(
        [{ id: 50, title: 'Lista precios', hasAudio: false, trigger_description: 'Enviar precios', followup_text: 'Tarro x1: $89.900' }],
        'audio',
        '',
        'Flujo de texto'
    );
    assert(textOnlyHist.includes('Flujo de respuesta enviado') && textOnlyHist.includes('Tarro x1: $89.900'));

    const b1 = mgr.getTenantBillingBreakdown({ plan_name: 'Plan Básico 30K', amount_paid: 30000, enabled_modules: JSON.stringify(['crm_sheets']) });
    assert.strictEqual(b1.totalMonthly, 30000);
    const b2 = mgr.getTenantBillingBreakdown({ plan_name: 'Plan Básico 30K', amount_paid: 30000, enabled_modules: JSON.stringify(['voice_stt', 'crm_sheets', 'scheduled_followups']) });
    assert.strictEqual(b2.totalMonthly, 65000);
    assert.strictEqual(b2.modules[0].key, 'crm_sheets');
    assert.strictEqual(b2.modules[0].included, true);
    const billMsg = mgr.formatBotBillingMessage({ owner_name: 'Johann', business_name: 'Kromex', plan_name: 'Plan Básico 30K', amount_paid: 30000, enabled_modules: JSON.stringify(['voice_stt', 'crm_sheets', 'scheduled_followups']) }, 2);
    assert(billMsg.includes('Datos & Sheets en Vivo: Incluido ($0)'));
    assert(billMsg.includes('Transcripción de Audios Entrantes (STT): +$15.000 COP'));
    assert(billMsg.includes('Total a transferir:* $65.000 COP'));
    console.log('   ✅ saasBotManager.js verificado OK.');

    console.log('\n🎉 ALL_TESTS_PASSED');
}

runTests().catch(err => {
    console.error('❌ TEST FAILED:', err);
    process.exit(1);
});

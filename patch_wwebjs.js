const fs = require('fs');
const path = require('path');

const wwebjsRoot = fs.existsSync('/root/whatbot/node_modules/whatsapp-web.js')
    ? '/root/whatbot/node_modules/whatsapp-web.js'
    : path.join(__dirname, 'node_modules', 'whatsapp-web.js');

const authStorePath = path.join(wwebjsRoot, 'src/util/Injected/AuthStore/AuthStore.js');
let authStoreContent = fs.readFileSync(authStorePath, 'utf8');
authStoreContent = authStoreContent.replace(
    /window\.AuthStore\.AppState = .*/,
    "window.AuthStore.AppState = (window.require && typeof window.require === 'function' && window.require('WAWebSocketModel')) ? window.require('WAWebSocketModel').Socket : null;"
);
fs.writeFileSync(authStorePath, authStoreContent);
console.log('AuthStore.js patched');

const clientPath = path.join(wwebjsRoot, 'src/Client.js');
let clientContent = fs.readFileSync(clientPath, 'utf8');

const target1 = `        if (isCometOrAbove) {
            await this.pupPage.evaluate(ExposeAuthStore);`;

const repl1 = `        if (isCometOrAbove) {
            let asStart = Date.now();
            while (asStart > (Date.now() - timeout)) {
                const ready = await this.pupPage.evaluate(() => {
                    return typeof window.require === 'function' &&
                           !!window.require('WAWebSocketModel')?.Socket &&
                           !!window.require('WAWebConnModel')?.Conn;
                }).catch(() => false);
                if (ready) break;
                await new Promise(r => setTimeout(r, 200));
            }
            await this.pupPage.evaluate(ExposeAuthStore);`;

if (clientContent.includes(target1)) {
    clientContent = clientContent.replace(target1, repl1);
    console.log('Client.js target1 patched');
} else {
    console.log('Client.js target1 NOT found (already patched?)');
}

const target2 = `        await this.pupPage.evaluate(() => {
            window.AuthStore.AppState.on('change:state', (_AppState, state) => { window.onAuthAppStateChangedEvent(state); });
            window.AuthStore.AppState.on('change:hasSynced', () => { window.onAppStateHasSyncedEvent(); });
            window.AuthStore.Cmd.on('offline_progress_update', () => {
                window.onOfflineProgressUpdateEvent(window.AuthStore.OfflineMessageHandler.getOfflineDeliveryProgress()); 
            });
            window.AuthStore.Cmd.on('logout', async () => {
                await window.onLogoutEvent();
            });
        });`;

const repl2 = `        await this.pupPage.evaluate(() => {
            const appState = window.AuthStore && window.AuthStore.AppState;
            if (appState && typeof appState.on === 'function') {
                if (appState.hasSynced) {
                    window.onAppStateHasSyncedEvent();
                }
                appState.on('change:state', (_AppState, state) => { window.onAuthAppStateChangedEvent(state); });
                appState.on('change:hasSynced', (_AppState, hasSynced) => { if (hasSynced) window.onAppStateHasSyncedEvent(); });
            }
            const cmd = window.AuthStore && window.AuthStore.Cmd;
            if (cmd && typeof cmd.on === 'function') {
                cmd.on('offline_progress_update', () => {
                    window.onOfflineProgressUpdateEvent(window.AuthStore.OfflineMessageHandler?.getOfflineDeliveryProgress?.()); 
                });
                cmd.on('logout', async () => {
                    await window.onLogoutEvent();
                });
            }
        });`;

if (clientContent.includes(target2)) {
    clientContent = clientContent.replace(target2, repl2);
    console.log('Client.js target2 patched');
} else {
    console.log('Client.js target2 NOT found (already patched?)');
}

fs.writeFileSync(clientPath, clientContent);

// 3. Patch Message.js for downloadMedia() and LID / $1 ID resolution
const messagePath = path.join(wwebjsRoot, 'src/structures/Message.js');

if (fs.existsSync(messagePath)) {
    let msgContent = fs.readFileSync(messagePath, 'utf8');

    // Patch 3A: ID normalization in _patch(data)
    const patchIdTarget = `        this.id = data.id;\n\n        /**`;
    const patchIdRepl = `        this.id = data.id;\n        if (this.id && !this.id._serialized && this.id.$1) {\n            this.id._serialized = this.id.$1;\n        }\n\n        /**`;
    if (msgContent.includes(patchIdTarget)) {
        msgContent = msgContent.replace(patchIdTarget, patchIdRepl);
        console.log('Message.js: ID normalization patched');
    } else {
        console.log('Message.js: ID normalization already present or target not matched');
    }

    // Patch 3B: Robust downloadMedia with LID lookup and active wait for RESOLVED
    const oldDownloadMediaRegex = /async downloadMedia\(\) \{[\s\S]*?if \(!result\) return undefined;\s*return new MessageMedia\(result\.mimetype, result\.data, result\.filename, result\.filesize\);\s*\}/;

    const newDownloadMedia = `async downloadMedia() {
        if (!this.hasMedia) {
            return undefined;
        }

        const idInfo = {
            serialized: this.id ? (this.id._serialized || this.id.$1) : null,
            dollar1: this.id ? this.id.$1 : null,
            id: this.id ? this.id.id : null
        };

        const result = await this.client.pupPage.evaluate(async (idInfo) => {
            const rawMsgId = (typeof idInfo === 'string') ? idInfo : (idInfo?.serialized || idInfo?.dollar1 || idInfo?.id);
            let msg = window.Store.Msg.get(rawMsgId);

            if (!msg && idInfo?.dollar1) {
                msg = window.Store.Msg.get(idInfo.dollar1);
            }

            if (!msg && window.Store.Msg.getMessagesById && rawMsgId) {
                try {
                    const res = await window.Store.Msg.getMessagesById([rawMsgId]);
                    msg = res?.messages?.[0];
                } catch (e) {}
            }

            if (!msg && idInfo?.id) {
                const models = window.Store.Msg.getModelsArray ? window.Store.Msg.getModelsArray() : (window.Store.Msg.models || []);
                msg = models.find(m => {
                    if (!m || !m.id) return false;
                    return m.id.id === idInfo.id ||
                           m.id._serialized === idInfo.serialized ||
                           m.id.$1 === idInfo.dollar1 ||
                           m.id._serialized === idInfo.dollar1;
                });
            }

            if (!msg || !msg.mediaData || msg.mediaData.mediaStage === 'REUPLOADING') {
                return null;
            }

            if (msg.mediaData.mediaStage !== 'RESOLVED') {
                try {
                    await msg.downloadMedia({
                        downloadEvenIfExpensive: true,
                        rmrReason: 1
                    });
                } catch (e) {}

                // Active wait for mediaStage to transition from FETCHING to RESOLVED
                const startTime = Date.now();
                while (msg.mediaData && msg.mediaData.mediaStage !== 'RESOLVED' && (Date.now() - startTime) < 15000) {
                    if (msg.mediaData.mediaStage && msg.mediaData.mediaStage.includes('ERROR')) {
                        break;
                    }
                    await new Promise(r => setTimeout(r, 250));
                }
            }

            if (!msg.mediaData || msg.mediaData.mediaStage !== 'RESOLVED') {
                return undefined;
            }

            try {
                const mockQpl = {
                    addAnnotations: function() { return this; },
                    addPoint: function() { return this; }
                };
                const decryptedMedia = await window.Store.DownloadManager.downloadAndMaybeDecrypt({
                    directPath: msg.directPath,
                    encFilehash: msg.encFilehash,
                    filehash: msg.filehash,
                    mediaKey: msg.mediaKey,
                    mediaKeyTimestamp: msg.mediaKeyTimestamp,
                    type: msg.type,
                    signal: (new AbortController).signal,
                    downloadQpl: mockQpl
                });

                const data = await (window.WWebJS.arrayBufferToBase64Async ? 
                    window.WWebJS.arrayBufferToBase64Async(decryptedMedia) : 
                    window.WWebJS.arrayBufferToBase64(decryptedMedia));

                return {
                    data,
                    mimetype: msg.mimetype,
                    filename: msg.filename,
                    filesize: msg.size
                };
            } catch (e) {
                if(e.status && e.status === 404) return undefined;
                throw e;
            }
        }, idInfo);

        if (!result) return undefined;
        return new MessageMedia(result.mimetype, result.data, result.filename, result.filesize);
    }`;

    if (oldDownloadMediaRegex.test(msgContent)) {
        msgContent = msgContent.replace(oldDownloadMediaRegex, newDownloadMedia);
        console.log('Message.js: downloadMedia patched successfully');
        fs.writeFileSync(messagePath, msgContent);
    } else {
        console.log('Message.js: old downloadMedia not matched (already patched?)');
    }
}

// 4. Patch Utils.js: sanitize mediaOptions spread (__x_id / id collision) and wrap sendSeen defensively
const utilsPath = path.join(wwebjsRoot, 'src/util/Injected/Utils.js');
if (fs.existsSync(utilsPath)) {
    let utilsContent = fs.readFileSync(utilsPath, 'utf8');
    let utilsModified = false;

    // Patch 4A: Sanitize mediaOptions & mediaOptions.toJSON() in window.WWebJS.sendMessage
    const mediaTarget = `        const ephemeralFields = window.Store.EphemeralFields.getEphemeralFields(chat);

        const message = {
            ...options,
            id: newMsgKey,
            ack: 0,
            body: content,
            from: from,
            to: chat.id,
            local: true,
            self: 'out',
            t: parseInt(new Date().getTime() / 1000),
            isNewMsg: true,
            type: 'chat',
            ...ephemeralFields,
            ...mediaOptions,
            ...(mediaOptions.toJSON ? mediaOptions.toJSON() : {}),`;

    const mediaRepl = `        const ephemeralFields = window.Store.EphemeralFields.getEphemeralFields(chat);

        // Sanitize MediaData fields so internal __x_id / id properties do not overwrite newMsgKey
        const safeMediaFields = {};
        if (mediaOptions && typeof mediaOptions === 'object') {
            const rawMediaJson = typeof mediaOptions.toJSON === 'function' ? mediaOptions.toJSON() : {};
            const sources = [mediaOptions, rawMediaJson];
            for (const src of sources) {
                if (!src || typeof src !== 'object') continue;
                for (const key of Object.keys(src)) {
                    if (
                        key === 'id' ||
                        key === '__x_id' ||
                        key.startsWith('__x_') ||
                        key === '_events' ||
                        key === 'parent' ||
                        key === 'collection'
                    ) {
                        continue;
                    }
                    if (src[key] !== undefined) {
                        safeMediaFields[key] = src[key];
                    }
                }
            }
        }

        const message = {
            ...options,
            id: newMsgKey,
            ack: 0,
            body: content,
            from: from,
            to: chat.id,
            local: true,
            self: 'out',
            t: parseInt(new Date().getTime() / 1000),
            isNewMsg: true,
            type: 'chat',
            ...ephemeralFields,
            ...safeMediaFields,`;

    if (utilsContent.includes('safeMediaFields')) {
        console.log('Utils.js: mediaOptions sanitizer already present');
    } else if (utilsContent.includes(mediaTarget)) {
        utilsContent = utilsContent.replace(mediaTarget, mediaRepl);
        // Ensure id and __x_id are strictly enforced right after message construction
        const postMsgTarget = `            ...extraOptions
        };`;
        const postMsgRepl = `            ...extraOptions
        };
        delete message.__x_id;
        message.id = newMsgKey;`;
        if (utilsContent.includes(postMsgTarget)) {
            utilsContent = utilsContent.replace(postMsgTarget, postMsgRepl);
        }
        utilsModified = true;
        console.log('Utils.js: mediaOptions sanitizer patched successfully');
    } else {
        console.warn('Utils.js: mediaTarget NOT found');
    }

    // Patch 4B: Defensive sendSeen wrapper so memoizer/Store errors never abort message sending
    const sendSeenTarget = `    window.WWebJS.sendSeen = async (chatId) => {
        const chat = await window.WWebJS.getChat(chatId, { getAsModel: false });
        if (chat) {
            window.Store.WAWebStreamModel.Stream.markAvailable();
            await window.Store.SendSeen.sendSeen({
                chat: chat,
                threadId: undefined
            });         
            window.Store.WAWebStreamModel.Stream.markUnavailable();
            return true;
        }
        return false;
    };`;

    const sendSeenRepl = `    window.WWebJS.sendSeen = async (chatId) => {
        // __whatbotSendSeenPatched
        try {
            const chat = await window.WWebJS.getChat(chatId, { getAsModel: false });
            if (chat) {
                window.Store.WAWebStreamModel.Stream.markAvailable();
                try {
                    await window.Store.SendSeen.sendSeen({
                        chat: chat,
                        threadId: undefined
                    });
                } finally {
                    window.Store.WAWebStreamModel.Stream.markUnavailable();
                }
                return true;
            }
        } catch (_) {
            return false;
        }
        return false;
    };`;

    if (utilsContent.includes('__whatbotSendSeenPatched')) {
        console.log('Utils.js: sendSeen defensive wrapper already present');
    } else if (utilsContent.includes(sendSeenTarget)) {
        utilsContent = utilsContent.replace(sendSeenTarget, sendSeenRepl);
        utilsModified = true;
        console.log('Utils.js: sendSeen defensive wrapper patched successfully');
    } else {
        console.warn('Utils.js: sendSeenTarget NOT found');
    }

    if (utilsModified) {
        fs.writeFileSync(utilsPath, utilsContent);
    }
}

console.log('Done!');


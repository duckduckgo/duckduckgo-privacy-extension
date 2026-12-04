const allowedMessages = ['openShareFeedbackPage', 'addDebugFlag', 'pageReloaded', 'getBreakageReportValues', 'breakageReportResult'];

// Messages from the background passed on to content-scope-scripts in the main
// world. The tab also receives messages meant for other content scripts, such
// as message bridge pushes, which the main world has no use for.
const forwardedMessages = ['getBreakageReportValues'];

function getSecret() {
    return new Promise((resolve) => {
        window.addEventListener(
            'ddg-secret',
            (event) => {
                event.stopImmediatePropagation();
                resolve(event.detail);
            },
            { once: true },
        );
    });
}

async function init() {
    const secretPromise = getSecret();

    // send off a message to the background to get config for this frame
    chrome.runtime.sendMessage(
        {
            messageType: 'registeredContentScript',
            options: {
                documentUrl: window.location.href,
            },
        },
        async (argumentsObject) => {
            // Potentially corrupted argumentsObject, don't init
            if (!argumentsObject) return;
            // Setup debugging messages if necessary.
            if (argumentsObject.debug) {
                window.addEventListener('message', (message) => {
                    if (message.data.action && message.data.message) {
                        chrome.runtime.sendMessage({
                            messageType: 'debuggerMessage',
                            options: message.data,
                        });
                    }
                });
            }
            // if we didn't get the secret yet, wait for it
            const secret = await secretPromise;
            // Init the content-scope-scripts with the argumentsObject.
            window.dispatchEvent(
                new CustomEvent(secret, {
                    detail: JSON.stringify({
                        type: 'register',
                        argumentsObject,
                    }),
                }),
            );
        },
    );

    const secret = await secretPromise;

    // Content-scope-script messaging proxy, to allow content script features to
    // send messages to the extension's background and receive a response.
    window.addEventListener('sendMessageProxy' + secret, (event) => {
        event.stopImmediatePropagation();

        if (!(event instanceof CustomEvent) || !event?.detail) {
            return console.warn('no details in sendMessage proxy', event);
        }

        const eventDetail = JSON.parse(event.detail);
        const messageType = eventDetail.messageType;
        if (!allowedMessages.includes(messageType)) {
            return console.warn('Ignoring invalid sendMessage messageType', messageType);
        }

        // Messages arriving here come from the page's main world, so they are
        // untrusted - we prevent arbitrary keys by rebuilding the object instead of blinding passing all of event.detail
        const proxiedMessage = {
            messageType,
            options: eventDetail.options,
        };

        chrome.runtime.sendMessage(proxiedMessage, (response) => {
            const message = {
                type: 'update',
                messageType: 'response',
                responseMessageType: messageType,
                response,
            };

            window.dispatchEvent(
                new CustomEvent(secret, {
                    detail: JSON.stringify(message),
                }),
            );
        });
    });

    chrome.runtime.onMessage.addListener((message) => {
        if (!forwardedMessages.includes(message?.messageType)) {
            return;
        }
        window.dispatchEvent(
            new CustomEvent(secret, {
                detail: JSON.stringify(message),
            }),
        );
    });
}

init();

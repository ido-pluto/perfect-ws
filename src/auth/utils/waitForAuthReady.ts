import { MessageEvent, WebSocketForce } from '../../utils/WebSocketForce.js';
import { AUTH_READY_MESSAGE } from '../config.js';

/** Resolves `true` when the peer reports its persistent router is attached, `false` if the socket closes or `signal` aborts first. */
export function waitForAuthReady(ws: WebSocketForce, signal?: AbortSignal) {
    return new Promise<boolean>(resolve => {
        const settle = (isReady: boolean) => {
            ws.removeEventListener('message', onMessage);
            ws.removeEventListener('close', onFailure);
            signal?.removeEventListener('abort', onFailure);
            resolve(isReady);
        };
        const onMessage = (event: MessageEvent) => {
            if (String(event.data) === AUTH_READY_MESSAGE) settle(true);
        };
        const onFailure = () => settle(false);

        ws.addEventListener('message', onMessage);
        ws.addEventListener('close', onFailure);
        signal?.addEventListener('abort', onFailure);
    });
}

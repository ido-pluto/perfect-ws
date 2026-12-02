import { Inflate, deflateSync } from 'fflate';
import { Packr, Unpackr } from 'msgpackr';
import { PerfectWSError } from '../PerfectWSError.js';
import { errorMessage } from './errorMessage.js';

export const DEFAULT_MAX_MESSAGE_SIZE = 30 * 1024 * 1024;
export const HANDSHAKE_MAX_MESSAGE_SIZE = 64 * 1024;

export type MessageCodecOptions = {
    maxMessageSize: number;
    compressionThreshold: number;
    acceptCompressedMessages: boolean;
};

// A compressed message is the byte 0xC1 (MessagePack never uses it), the 4 byte size of the plain message, then DEFLATE data.
const COMPRESSED_FRAME = 0xc1;
const COMPRESSED_HEADER_SIZE = 5;
// DEFLATE cannot expand data more than about 1032 times.
const MAX_DEFLATE_RATIO = 1032;
const INFLATE_STEP = 4096;

const packr = new Packr({ useRecords: false });
const unpackr = new Unpackr({ useRecords: false, copyBuffers: true, structuredClone: false });

function assertMessageSize(bytes: number, maxMessageSize: number) {
    if (bytes > maxMessageSize) {
        throw new PerfectWSError(`Message of ${ bytes } bytes exceeds the maxMessageSize limit of ${ maxMessageSize } bytes`, 'messageTooLarge');
    }
}

function pack(message: unknown) {
    try {
        return new Uint8Array(packr.pack(message));
    } catch (error) {
        throw new PerfectWSError(errorMessage(error), 'invalidMessage');
    }
}

export function encodeMessage(message: unknown, { maxMessageSize, compressionThreshold }: MessageCodecOptions): Uint8Array {
    const packed = pack(message);
    assertMessageSize(packed.byteLength, maxMessageSize);
    if (packed.byteLength < compressionThreshold) return packed;

    const deflated = deflateSync(packed);
    if (COMPRESSED_HEADER_SIZE + deflated.byteLength >= packed.byteLength) return packed;

    const frame = new Uint8Array(COMPRESSED_HEADER_SIZE + deflated.byteLength);
    frame[0] = COMPRESSED_FRAME;
    new DataView(frame.buffer).setUint32(1, packed.byteLength);
    frame.set(deflated, COMPRESSED_HEADER_SIZE);
    return frame;
}

function inflateFrame(frame: Uint8Array, { maxMessageSize, acceptCompressedMessages }: MessageCodecOptions) {
    if (!acceptCompressedMessages) throw new PerfectWSError('Compressed messages are not accepted here', 'invalidMessage');
    if (frame.byteLength < COMPRESSED_HEADER_SIZE) throw new PerfectWSError('A compressed message is missing its header', 'invalidMessage');

    const packedSize = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1);
    assertMessageSize(packedSize, maxMessageSize);
    const deflated = frame.subarray(COMPRESSED_HEADER_SIZE);
    if (packedSize > deflated.byteLength * MAX_DEFLATE_RATIO) {
        throw new PerfectWSError('A compressed message declares a size its data cannot expand to', 'invalidMessage');
    }

    // Small steps let a message that expands past its declared size be stopped early.
    const packed = new Uint8Array(packedSize);
    let written = 0;
    const inflate = new Inflate(chunk => {
        if (written + chunk.byteLength > packedSize) throw new PerfectWSError('A compressed message is larger than its declared size', 'invalidMessage');
        packed.set(chunk, written);
        written += chunk.byteLength;
    });
    for (let at = 0; at < deflated.byteLength; at += INFLATE_STEP) {
        inflate.push(deflated.subarray(at, at + INFLATE_STEP), at + INFLATE_STEP >= deflated.byteLength);
    }
    if (written !== packedSize) throw new PerfectWSError('A compressed message is smaller than its declared size', 'invalidMessage');
    return packed;
}

export function decodeMessage(data: unknown, options: MessageCodecOptions): Record<string, unknown> {
    if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
        throw new PerfectWSError('A message must be binary', 'invalidMessage');
    }

    const frame = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    // unpack() builds an error out of the whole decoded value when a byte trails the message, which can stall the event loop.
    const messages = unpackr.unpackMultiple(frame[0] === COMPRESSED_FRAME ? inflateFrame(frame, options) : frame);
    if (messages.length !== 1) throw new PerfectWSError('A message must hold exactly one value', 'invalidMessage');
    const message = messages[0];
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
        throw new PerfectWSError('A message must be an object', 'invalidMessage');
    }
    return message as Record<string, unknown>;
}

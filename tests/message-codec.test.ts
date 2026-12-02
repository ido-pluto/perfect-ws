import { Packr } from 'msgpackr';
import { deflateSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { decodeMessage, encodeMessage, type MessageCodecOptions } from '../src/utils/messageCodec.ts';

const options: MessageCodecOptions = { maxMessageSize: 1024 * 1024, compressionThreshold: Infinity, acceptCompressedMessages: true };
const compressing: MessageCodecOptions = { ...options, compressionThreshold: 256 };
const COMPRESSED_FRAME = 0xc1;
const packr = new Packr({ useRecords: false });

const roundTrip = (message: unknown, send = options, receive = options) => decodeMessage(encodeMessage(message, send), receive);
const compressibleMessage = () => ({ requestId: 'list', data: Array.from({ length: 100 }, (_, id) => ({ id, name: `episode ${ id }`, tags: ['anime', 'sub'] })) });
const nested = (levels: number) => ({ requestId: 'deep', data: Array.from({ length: levels }).reduce<unknown>(inner => ({ inner }), 'leaf') });

function compressedFrame(declaredSize: number, packed: Uint8Array) {
    const deflated = deflateSync(packed);
    const frame = new Uint8Array(5 + deflated.byteLength);
    frame[0] = COMPRESSED_FRAME;
    new DataView(frame.buffer).setUint32(1, declaredSize);
    frame.set(deflated, 5);
    return frame;
}

describe('message codec values', () => {
    it('round trips plain values, undefined, dates and 64 bit integers', () => {
        const message = {
            text: 'שלום 🌍',
            numbers: [1, -2, 2 ** 40, 0.5, NaN, Infinity],
            flags: [true, false, null, undefined],
            nested: { deeply: { value: 'x' } },
            date: new Date(1_700_000_000_123),
            big: 9007199254740993n,
            bytes: new Uint8Array([1, 2, 3]),
            empty: { list: [], text: '' },
        };

        expect(roundTrip(message)).toEqual(message);
    });

    it('sends binary data of every kind as a plain Uint8Array of its bytes', () => {
        const received = roundTrip({
            buffer: Buffer.from([1, 2]),
            floats: new Float32Array([1.5]),
            arrayBuffer: new Uint8Array([3, 4]).buffer,
            view: new DataView(new Uint8Array([5, 6]).buffer),
        }) as Record<string, Uint8Array>;

        expect(Object.values(received).map(bytes => bytes.constructor)).toEqual([Uint8Array, Uint8Array, Uint8Array, Uint8Array]);
        expect([...received.buffer, ...received.floats, ...received.arrayBuffer, ...received.view]).toEqual([1, 2, 0, 0, 192, 63, 3, 4, 5, 6]);
    });

    it('gives binary data its own memory instead of a view into the received message', () => {
        const { bytes } = roundTrip({ bytes: new Uint8Array([1, 2, 3]), padding: 'x'.repeat(1000) }) as { bytes: Uint8Array };

        expect(bytes.buffer.byteLength).toBe(3);
    });

    it('turns what the format cannot carry into the nearest plain value', () => {
        const received = roundTrip({
            map: new Map([['key', 1]]),
            set: new Set([1, 2]),
            regexp: /a+/gi,
            callback: () => 1,
            negativeZero: -0,
            sparse: [1, , 3],
        });

        expect(received).toEqual({ map: { key: 1 }, set: [1, 2], regexp: ['a+', 'gi'], callback: undefined, negativeZero: 0, sparse: [1, undefined, 3] });
    });

    it('renames an own "__proto__" key instead of changing the prototype of what it builds', () => {
        const received = roundTrip(JSON.parse('{"__proto__": {"admin": true}, "ok": 1}')) as Record<string, unknown>;

        expect(Object.getPrototypeOf(received)).toBe(Object.prototype);
        expect(({} as Record<string, unknown>).admin).toBeUndefined();
        expect(received).toEqual({ __proto_: { admin: true }, ok: 1 });
    });

    it.each([
        ['a symbol', { value: Symbol('tag') }],
        ['a BigInt beyond 64 bits', { value: 2n ** 200n }],
        ['a circular reference', (() => { const circular: Record<string, unknown> = {}; circular.self = circular; return circular; })()],
        ['data nested far too deep', nested(20_000)],
    ])('refuses %s with an invalidMessage error', (_name, message) => {
        expect(() => encodeMessage(message, options)).toThrow(expect.objectContaining({ code: 'invalidMessage' }));
    });

    it('sends data nested well beyond 100 levels', () => {
        expect(roundTrip(nested(1000))).toEqual(nested(1000));
    });
});

describe('message size limit', () => {
    it('refuses to send a message over maxMessageSize', () => {
        expect(() => encodeMessage({ text: 'x'.repeat(200) }, { ...options, maxMessageSize: 100 }))
            .toThrow(expect.objectContaining({ code: 'messageTooLarge' }));
    });

    it('measures the size before compression, so the receiver accepts what was sent', () => {
        const limited = { ...compressing, maxMessageSize: 1000 };

        expect(() => encodeMessage({ text: 'x'.repeat(5000) }, limited)).toThrow(expect.objectContaining({ code: 'messageTooLarge' }));
    });

    it('keeps encoding correctly after a big message', () => {
        const big = { text: 'x'.repeat(5 * 1024 * 1024) };
        const roomy = { ...options, maxMessageSize: 10 * 1024 * 1024 };

        expect(roundTrip(big, roomy, roomy)).toEqual(big);
        expect(roundTrip({ small: true })).toEqual({ small: true });
    });
});

describe('message compression', () => {
    it('never compresses by default', () => {
        expect(encodeMessage(compressibleMessage(), options)[0]).not.toBe(COMPRESSED_FRAME);
    });

    it('leaves a message under the threshold as plain MessagePack', () => {
        const message = { small: true };

        expect(encodeMessage(message, compressing)).toEqual(new Uint8Array(packr.pack(message)));
    });

    it('compresses a compressible message over the threshold and restores it', () => {
        const message = compressibleMessage();
        const frame = encodeMessage(message, compressing);

        expect(frame[0]).toBe(COMPRESSED_FRAME);
        expect(frame.byteLength).toBeLessThan(encodeMessage(message, options).byteLength / 3);
        expect(decodeMessage(frame, options)).toEqual(message);
    });

    it('keeps a message plain when compressing would not make it smaller', () => {
        const message = { bytes: crypto.getRandomValues(new Uint8Array(2000)) };

        expect(encodeMessage(message, compressing)[0]).not.toBe(COMPRESSED_FRAME);
        expect(roundTrip(message, compressing)).toEqual(message);
    });

    it('reads compressed messages even when the receiver never compresses', () => {
        const message = compressibleMessage();

        expect(roundTrip(message, compressing, options)).toEqual(message);
    });

    it('refuses compressed messages from a peer that has not logged in', () => {
        const frame = encodeMessage(compressibleMessage(), compressing);

        expect(() => decodeMessage(frame, { ...options, acceptCompressedMessages: false }))
            .toThrow(expect.objectContaining({ code: 'invalidMessage' }));
    });

    it('refuses a compressed message that claims to expand past maxMessageSize before inflating it', () => {
        const claimsHuge = compressedFrame(500 * 1024 * 1024, new Uint8Array(1000));

        expect(() => decodeMessage(claimsHuge, options)).toThrow(expect.objectContaining({ code: 'messageTooLarge' }));
    });

    it('refuses a compressed message that declares a size its data cannot expand to', () => {
        const tooGood = compressedFrame(900 * 1024, new Uint8Array(1000));

        expect(() => decodeMessage(tooGood, options)).toThrow(expect.objectContaining({ code: 'invalidMessage', message: expect.stringContaining('cannot expand') }));
    });

    it('stops inflating a compressed message as soon as it passes its declared size', () => {
        const expandsFurther = compressedFrame(10, new Uint8Array(20 * 1024 * 1024));

        expect(() => decodeMessage(expandsFurther, options)).toThrow('larger than its declared size');
    });

    it('refuses a compressed message that is smaller than it declares', () => {
        const packed = new Uint8Array(packr.pack({ a: 1 }));

        expect(() => decodeMessage(compressedFrame(packed.byteLength + 10, packed), options))
            .toThrow(expect.objectContaining({ code: 'invalidMessage' }));
    });
});

describe('reading messages', () => {
    it('reads an ArrayBuffer, a Buffer and a view into a larger buffer', () => {
        const message = { value: 'ok' };
        const packed = encodeMessage(message, options);
        const padded = new Uint8Array(packed.byteLength + 6);
        padded.set(packed, 3);

        expect(decodeMessage(packed.slice().buffer, options)).toEqual(message);
        expect(decodeMessage(Buffer.from(packed), options)).toEqual(message);
        expect(decodeMessage(padded.subarray(3, 3 + packed.byteLength), options)).toEqual(message);
    });

    it.each([
        ['garbage', new Uint8Array([1, 2, 3])],
        ['a truncated message', packr.pack({ a: 'x'.repeat(50) }).subarray(0, 20)],
    ])('refuses %s', (_name, data) => {
        expect(() => decodeMessage(data, options)).toThrow();
    });

    it.each([
        ['a text frame', 'a text frame'],
        ['an array', packr.pack([1, 2])],
        ['a number', packr.pack(5)],
        ['null', packr.pack(null)],
    ])('refuses %s as an invalid message', (_name, data) => {
        expect(() => decodeMessage(data, options)).toThrow(expect.objectContaining({ code: 'invalidMessage' }));
    });

    it.each([
        ['a lone compression marker', new Uint8Array([COMPRESSED_FRAME])],
        ['a compression marker with half a header', new Uint8Array([COMPRESSED_FRAME, 0, 0])],
    ])('refuses %s as an invalid message', (_name, data) => {
        expect(() => decodeMessage(data, options)).toThrow(expect.objectContaining({ code: 'invalidMessage' }));
    });

    it.each([1, 5, -5])('refuses an extension of type %i that a peer made up', (type) => {
        const frame = new Uint8Array([0x81, 0xa1, 0x61, 0xd4, type & 0xff, 0x00]);

        expect(() => decodeMessage(frame, options)).toThrow();
    });

    it('refuses a message followed by a stray byte', () => {
        const frame = new Uint8Array([...packr.pack({ a: 1 }), 0xc0]);

        expect(() => decodeMessage(frame, options)).toThrow(expect.objectContaining({ code: 'invalidMessage', message: expect.stringContaining('exactly one') }));
    });

    it('refuses a message with a circular reference', () => {
        const circular: unknown[] = [1];
        circular.push(circular);
        const frame = new Packr({ useRecords: false, structuredClone: true }).pack({ list: circular });

        expect(() => decodeMessage(frame, options)).toThrow();
    });

    it('refuses an array that claims more items than the message has bytes', () => {
        const claims30Million = new Uint8Array([0x81, 0xa1, 0x61, 0xdd, 0x01, 0xc9, 0xc3, 0x80, 0xc0]);

        expect(() => decodeMessage(claims30Million, options)).toThrow();
    });

    it('refuses nested arrays that each claim most of the message but together claim far more', () => {
        const size = 64 * 1024;
        const frame = new Uint8Array(size);
        frame.set([0x81, 0xa1, 0x61]);
        let at = 3;
        for (let level = 0; level < 998; level++) {
            frame[at++] = 0xdd;
            new DataView(frame.buffer).setUint32(at, size - 1000);
            at += 4;
        }

        expect(() => decodeMessage(frame, options)).toThrow();
    });

    it('refuses a message nested far too deep and keeps decoding afterwards', () => {
        const tooDeep = new Uint8Array(1_000_000).fill(0x91);
        const bigOptions = { ...options, maxMessageSize: Infinity };

        expect(() => decodeMessage(tooDeep, bigOptions)).toThrow();
        expect(roundTrip({ still: 'works' })).toEqual({ still: 'works' });
    });
});

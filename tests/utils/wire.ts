import { decodeMessage, encodeMessage, type MessageCodecOptions } from '../../src/utils/messageCodec.ts';

const plain: MessageCodecOptions = { maxMessageSize: Infinity, compressionThreshold: Infinity, acceptCompressedMessages: true };

/** Encodes and decodes a message the way the protocol ships it, for tests that read or craft raw frames. */
export const serializeMessage = (message: unknown) => encodeMessage(message, plain);

export const deserializeMessage = (data: unknown) => decodeMessage(data, plain);

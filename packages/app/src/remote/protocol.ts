// The named-field MessagePack contract shared with the server. UUIDs remain
// strings on the wire, while credentials and complete ssh-agent packets use
// MessagePack's binary representation.

import {decode as decodeMessagePack, encode as encodeMessagePack} from '@msgpack/msgpack';
import {objectToCamel, objectToSnake} from 'ts-case-convert';
import {z} from 'zod';

import type {Bytes} from 'app/utils/bytes';

export const protocolVersion = 1;

const MAX_LABEL_LENGTH = 128;
const MAX_CREDENTIAL_LENGTH = 128;
const MAX_PUSH_ENDPOINT_LENGTH = 4096;
const MAX_IDENTITIES = 64;
const MAX_IDENTITY_KEY_BLOB_LENGTH = 16 * 1024;
const MAX_IDENTITY_COMMENT_LENGTH = 1024;
const MAX_CONTEXT_REASON_LENGTH = 512;
const MAX_CONTEXT_COMMAND_ARGUMENTS = 128;
const MAX_CONTEXT_COMMAND_LENGTH = 16 * 1024;
const MAX_U32 = 0xffffffff;

const bytesSchema = z.custom<Bytes>(
  value => value instanceof Uint8Array && value.buffer instanceof ArrayBuffer,
  'expected MessagePack binary data',
);

const credentialSchema = bytesSchema.refine(
  value => value.length > 0 && value.length <= MAX_CREDENTIAL_LENGTH,
  `credential must contain between 1 and ${MAX_CREDENTIAL_LENGTH} bytes`,
);

const vapidPublicKeySchema = bytesSchema.refine(
  value => value.length === 65 && value[0] === 4,
  'VAPID public key must be a 65-byte uncompressed P-256 point',
);

const labelSchema = z.string().refine(value => {
  const length = new TextEncoder().encode(value).length;
  return length > 0 && length <= MAX_LABEL_LENGTH;
}, `label must contain between 1 and ${MAX_LABEL_LENGTH} UTF-8 bytes`);

const attemptSchema = z.number().int().min(0).max(MAX_U32);
const deadlineSchema = z.number().int().nonnegative().safe();

const pushEndpointSchema = z
  .url()
  .refine(
    value => new TextEncoder().encode(value).length <= MAX_PUSH_ENDPOINT_LENGTH,
    `push endpoint cannot exceed ${MAX_PUSH_ENDPOINT_LENGTH} UTF-8 bytes`,
  )
  .refine(value => new URL(value).protocol === 'https:', 'push endpoint must use HTTPS');

const base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/, 'expected base64url');

const p256dhSchema = base64UrlSchema.length(
  87,
  'p256dh must encode a 65-byte P-256 public key',
);

const authSecretSchema = base64UrlSchema.length(22, 'auth must encode a 16-byte secret');
const expirationTimeSchema = z.number().int().nonnegative().safe().nullable();

const identityKeyBlobSchema = bytesSchema.refine(
  value => value.length > 0 && value.length <= MAX_IDENTITY_KEY_BLOB_LENGTH,
  `key blob must contain between 1 and ${MAX_IDENTITY_KEY_BLOB_LENGTH} bytes`,
);

const identityCommentSchema = z
  .string()
  .refine(
    value => new TextEncoder().encode(value).length <= MAX_IDENTITY_COMMENT_LENGTH,
    `identity comment cannot exceed ${MAX_IDENTITY_COMMENT_LENGTH} UTF-8 bytes`,
  );

const wireIdentitySchema = z.object({
  key_blob: identityKeyBlobSchema,
  comment: identityCommentSchema,
});

const identitySchema = z.object({
  keyBlob: identityKeyBlobSchema,
  comment: identityCommentSchema,
});

const contextGroupIdSchema = z.string().regex(/^[0-9a-f]{32}$/, 'Invalid UUID');

const contextReasonSchema = printableTextSchema(
  MAX_CONTEXT_REASON_LENGTH,
  'context reason',
);

const contextCommandSchema = z
  .array(z.string())
  .min(1)
  .max(MAX_CONTEXT_COMMAND_ARGUMENTS)
  .refine(
    command => utf8Length(command.join('')) <= MAX_CONTEXT_COMMAND_LENGTH,
    `context command cannot exceed ${MAX_CONTEXT_COMMAND_LENGTH} UTF-8 bytes`,
  );

const wireRequestContextSchema = z.object({
  group_id: contextGroupIdSchema,
  reason: contextReasonSchema,
  command: contextCommandSchema,
});

const requestContextSchema = z.object({
  groupId: contextGroupIdSchema,
  reason: contextReasonSchema,
  command: contextCommandSchema,
});

const clientWireMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('pair_request'),
    label: labelSchema,
  }),
  z.object({
    type: z.literal('authenticate'),
    client_id: z.uuid(),
    credential: credentialSchema,
  }),
  z.object({
    type: z.literal('agent_ready'),
  }),
  z.object({
    type: z.literal('agent_locked'),
  }),
  z.object({
    type: z.literal('agent_response'),
    request_id: z.uuid(),
    attempt: attemptSchema,
    packet: bytesSchema,
  }),
  z.object({
    type: z.literal('set_push_subscription'),
    endpoint: pushEndpointSchema,
    expiration_time: expirationTimeSchema,
    p256_dh: p256dhSchema,
    auth: authSecretSchema,
  }),
  z.object({
    type: z.literal('set_identities'),
    identities: z.array(wireIdentitySchema).max(MAX_IDENTITIES),
  }),
  z.object({
    type: z.literal('pong'),
  }),
]);

const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('pair_request'),
    label: labelSchema,
  }),
  z.object({
    type: z.literal('authenticate'),
    clientId: z.uuid(),
    credential: credentialSchema,
  }),
  z.object({
    type: z.literal('agent_ready'),
  }),
  z.object({
    type: z.literal('agent_locked'),
  }),
  z.object({
    type: z.literal('agent_response'),
    requestId: z.uuid(),
    attempt: attemptSchema,
    packet: bytesSchema,
  }),
  z.object({
    type: z.literal('set_push_subscription'),
    endpoint: pushEndpointSchema,
    expirationTime: expirationTimeSchema,
    p256Dh: p256dhSchema,
    auth: authSecretSchema,
  }),
  z.object({
    type: z.literal('set_identities'),
    identities: z.array(identitySchema).max(MAX_IDENTITIES),
  }),
  z.object({
    type: z.literal('pong'),
  }),
]);

const serverWireMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('paired'),
    server_id: z.uuid(),
    client_id: z.uuid(),
    credential: credentialSchema,
    session_id: z.uuid(),
    vapid_public_key: vapidPublicKeySchema,
  }),
  z.object({
    type: z.literal('authenticated'),
    server_id: z.uuid(),
    session_id: z.uuid(),
    vapid_public_key: vapidPublicKeySchema,
  }),
  z.object({
    type: z.literal('rejected'),
  }),
  z.object({
    type: z.literal('agent_request'),
    request_id: z.uuid(),
    attempt: attemptSchema,
    requested_at: deadlineSchema,
    deadline: deadlineSchema,
    packet: bytesSchema,
    context: wireRequestContextSchema.optional(),
  }),
  z.object({
    type: z.literal('cancel_request'),
    request_id: z.uuid(),
    attempt: attemptSchema,
  }),
  z.object({
    type: z.literal('ping'),
  }),
]);

const serverMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('paired'),
    serverId: z.uuid(),
    clientId: z.uuid(),
    credential: credentialSchema,
    sessionId: z.uuid(),
    vapidPublicKey: vapidPublicKeySchema,
  }),
  z.object({
    type: z.literal('authenticated'),
    serverId: z.uuid(),
    sessionId: z.uuid(),
    vapidPublicKey: vapidPublicKeySchema,
  }),
  z.object({
    type: z.literal('rejected'),
  }),
  z.object({
    type: z.literal('agent_request'),
    requestId: z.uuid(),
    attempt: attemptSchema,
    requestedAt: deadlineSchema,
    deadline: deadlineSchema,
    packet: bytesSchema,
    context: requestContextSchema.optional(),
  }),
  z.object({
    type: z.literal('cancel_request'),
    requestId: z.uuid(),
    attempt: attemptSchema,
  }),
  z.object({
    type: z.literal('ping'),
  }),
]);

const clientMessageCodec = z.codec(clientWireMessageSchema, clientMessageSchema, {
  decode: message => objectToCamel(message) as z.output<typeof clientMessageSchema>,
  encode: message => objectToSnake(message) as z.output<typeof clientWireMessageSchema>,
});

const serverMessageCodec = z.codec(serverWireMessageSchema, serverMessageSchema, {
  decode: message => objectToCamel(message) as z.output<typeof serverMessageSchema>,
  encode: message => objectToSnake(message) as z.output<typeof serverWireMessageSchema>,
});

export type ClientMessage = z.output<typeof clientMessageCodec>;
export type ServerMessage = z.output<typeof serverMessageCodec>;
export type RequestContext = z.output<typeof requestContextSchema>;

export type ClientHandshake = Extract<
  ClientMessage,
  {type: 'pair_request' | 'authenticate'}
>;

export type ServerHandshake = Extract<
  ServerMessage,
  {type: 'paired' | 'authenticated' | 'rejected'}
>;

function messagePackCodec<Schema extends z.core.$ZodType>(schema: Schema) {
  return z.codec(bytesSchema, schema, {
    decode: frame => decodeMessagePack(frame) as z.input<Schema>,
    encode: encodeMessagePack,
  });
}

const clientEnvelope = z.object({
  version: z.literal(protocolVersion),
  message: clientMessageCodec,
});

const clientCodec = messagePackCodec(clientEnvelope);

const serverEnvelope = z.object({
  version: z.literal(protocolVersion),
  message: serverMessageCodec,
});

const serverCodec = messagePackCodec(serverEnvelope);

/**
 * Encode and validate one client message as a versioned named-field
 * MessagePack envelope.
 */
export function encodeClientMessage(message: ClientMessage): Bytes {
  return clientCodec.encode({version: protocolVersion, message});
}

/**
 * Decode and validate one server MessagePack envelope received from the
 * WebSocket.
 */
export function decodeServerMessage(frame: Bytes): ServerMessage {
  return serverCodec.decode(frame).message;
}

function printableTextSchema(maxLength: number, label: string) {
  return z
    .string()
    .refine(
      value => utf8Length(value) > 0 && utf8Length(value) <= maxLength,
      `${label} must contain between 1 and ${maxLength} UTF-8 bytes`,
    )
    .refine(
      value =>
        Array.from(value).every(
          character => character === ' ' || !/[\p{Cc}\p{White_Space}]/u.test(character),
        ),
      `${label} must be printable`,
    );
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** A software passkey (WebAuthn authenticator, ES256, no attestation), for the tests: what a device would answer. */
import crypto from "node:crypto";

const b64url = (b: Buffer) => b.toString("base64url");
const sha256 = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest();

// Just enough CBOR for an attestation object and a COSE key: integers, byte and text strings, maps.
function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) =>
    n < 24 ? Buffer.from([(major << 5) | n])
    : n < 256 ? Buffer.from([(major << 5) | 24, n])
    : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  const entries = v instanceof Map ? [...v.entries()] : Object.entries(v as object);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export function authenticator(origin = "http://tasks.test") {
  const rpIdHash = sha256(new URL(origin).hostname);
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = crypto.randomBytes(16);
  let counter = 0;
  const clientData = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const count = () => Buffer.from([0, 0, 0, ++counter]);

  return {
    id: b64url(credentialId),
    /** The answer to the options of POST /api/me/passkeys/options. */
    register(options: { challenge: string }) {
      const coseKey = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
      const idLength = Buffer.from([credentialId.length >> 8, credentialId.length & 255]);
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x41]), count(), Buffer.alloc(16), idLength, credentialId, coseKey]);
      return {
        id: b64url(credentialId), rawId: b64url(credentialId), type: "public-key", clientExtensionResults: {},
        response: {
          clientDataJSON: b64url(clientData("webauthn.create", options.challenge)),
          attestationObject: b64url(cbor({ fmt: "none", attStmt: {}, authData })),
          transports: ["internal"],
        },
      };
    },
    /** The answer to the options of POST /api/auth/passkey/options. */
    sign(options: { challenge: string }) {
      const authData = Buffer.concat([rpIdHash, Buffer.from([0x01]), count()]);
      const data = clientData("webauthn.get", options.challenge);
      const signature = crypto.sign("sha256", Buffer.concat([authData, sha256(data)]), privateKey);
      return {
        id: b64url(credentialId), rawId: b64url(credentialId), type: "public-key", clientExtensionResults: {},
        response: { clientDataJSON: b64url(data), authenticatorData: b64url(authData), signature: b64url(signature) },
      };
    },
  };
}

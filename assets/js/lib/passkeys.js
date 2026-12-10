import { serverRequest, signInWithPasskey } from "../serverPlatform.js?v=4.24.1.brand1";

export function supportsPasskeys() {
  return globalThis.isSecureContext === true && typeof globalThis.PublicKeyCredential === "function" &&
    typeof globalThis.navigator?.credentials?.get === "function" &&
    typeof globalThis.navigator?.credentials?.create === "function";
}

export function passkeyRequest(path, payload, signal) {
  return serverRequest(path, {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload), signal,
  });
}

function decode(value) {
  const encoded = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
}

function encode(bytes) {
  return bytes == null ? null : btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function serialize(credential) {
  if (!credential) throw new Error("No passkey was selected.");
  if (typeof credential.toJSON === "function") return credential.toJSON();
  const response = {clientDataJSON:encode(credential.response.clientDataJSON)};
  if (credential.response.attestationObject) {
    response.attestationObject = encode(credential.response.attestationObject);
    response.transports = credential.response.getTransports?.() || [];
  } else {
    response.authenticatorData = encode(credential.response.authenticatorData);
    response.signature = encode(credential.response.signature);
    response.userHandle = encode(credential.response.userHandle);
  }
  return {id:credential.id, rawId:encode(credential.rawId), type:credential.type,
    clientExtensionResults:credential.getClientExtensionResults(), response};
}

function browserOptions(options, registration) {
  const parser = registration ? "parseCreationOptionsFromJSON" : "parseRequestOptionsFromJSON";
  if (typeof PublicKeyCredential[parser] === "function") return PublicKeyCredential[parser](options);
  const result = {...options, challenge:decode(options.challenge)};
  const list = registration ? "excludeCredentials" : "allowCredentials";
  if (options[list]) result[list] = options[list].map(item => ({...item, id:decode(item.id)}));
  if (registration) result.user = {...options.user, id:decode(options.user.id)};
  return result;
}

export async function addPasskey(values, signal) {
  const setup = await passkeyRequest("/api/profile/passkeys/start", values, signal);
  const credential = await navigator.credentials.create({publicKey:browserOptions(setup.options, true), signal});
  return passkeyRequest("/api/profile/passkeys/finish",
    {request:setup.request, name:values.name, credential:serialize(credential)}, signal);
}

export async function usePasskey(signal) {
  const challenge = await passkeyRequest("/api/auth/passkeys/start", {}, signal);
  const credential = await navigator.credentials.get({publicKey:browserOptions(challenge.options, false), signal});
  return signInWithPasskey(serialize(credential), signal);
}

export function passkeyError(problem, fallback) {
  if (["AbortError", "NotAllowedError"].includes(problem.name)) return "The passkey prompt closed. Try again when you’re ready.";
  if (problem.name === "InvalidStateError") return "That passkey is already saved on your account.";
  return problem.message || fallback;
}

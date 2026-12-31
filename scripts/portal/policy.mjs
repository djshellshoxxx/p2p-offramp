/** Dedicated scriptless policy. A generated host recipe is not deployment evidence. */
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const reflectOwnKeys = Reflect.ownKeys;

function def(target, key, value) {
  const desc = objectCreate(null);
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

export const PORTAL_META_CSP = "default-src 'none'; script-src 'none'; style-src 'self'; connect-src 'none'; img-src 'none'; font-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'";

const rawPortalHeaders = {};
def(rawPortalHeaders, 'Content-Security-Policy', PORTAL_META_CSP + "; frame-ancestors 'none'");
def(rawPortalHeaders, 'Referrer-Policy', 'no-referrer');
def(rawPortalHeaders, 'X-Content-Type-Options', 'nosniff');
def(rawPortalHeaders, 'X-Frame-Options', 'DENY');
export const PORTAL_HEADERS = objectFreeze(rawPortalHeaders);

let recipe = '/*\n';
const headerKeys = reflectOwnKeys(PORTAL_HEADERS);
for (let i = 0; i < headerKeys.length; i++) {
  const name = headerKeys[i];
  if (typeof name !== 'string') continue;
  const desc = objectGetOwnPropertyDescriptor(PORTAL_HEADERS, name);
  if (desc && desc.enumerable) recipe += `  ${name}: ${desc.value}\n`;
}
export const PORTAL_HEADER_RECIPE = recipe;

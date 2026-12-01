export const GITHUB_HEADERS = {
  Accept: "application/vnd.github+json",
  "Content-Type": "application/json",
  "User-Agent": "org-manager-relay",
  "X-GitHub-Api-Version": "2022-11-28",
};

const cachedTokens = new Map();

export async function installationToken(env, owner, repo, permissions = { contents: "write" }, forceRefresh = false) {
  const appId = env.ORG_MANAGER_APP_ID;
  const key = JSON.stringify([appId, owner, repo, permissions]);
  const cached = cachedTokens.get(key);
  if (!forceRefresh && cached?.expiresAt - Date.now() > 5 * 60 * 1000) return cached.token;

  const jwt = await appJwt(appId, env.ORG_MANAGER_APP_PRIVATE_KEY ?? env.ORG_MANAGER_PRIVATE_KEY);
  const appHeaders = { ...GITHUB_HEADERS, Authorization: `Bearer ${jwt}` };
  const installationResponse = await fetch(`https://api.github.com/orgs/${owner}/installation`, { headers: appHeaders });
  if (!installationResponse.ok) {
    throw new Error(`Org-Manager installation lookup for ${owner} failed with HTTP ${installationResponse.status}.`);
  }
  const installation = await installationResponse.json();

  const tokenResponse = await fetch(`https://api.github.com/app/installations/${installation.id}/access_tokens`, {
    method: "POST",
    headers: appHeaders,
    body: JSON.stringify({ repositories: [repo], permissions }),
  });
  if (!tokenResponse.ok) throw new Error(`Org-Manager installation token request failed with HTTP ${tokenResponse.status}.`);
  const data = await tokenResponse.json();
  cachedTokens.set(key, { token: data.token, expiresAt: Date.parse(data.expires_at) });
  return data.token;
}

export function createWorkerGithubRequest(env, repository, permissions) {
  const [owner, repo] = repository.split("/");
  return async (method, path, body) => {
    const request = async (forceRefresh) => fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        ...GITHUB_HEADERS,
        "X-GitHub-Api-Version": "2026-03-10",
        Authorization: `Bearer ${await installationToken(env, owner, repo, permissions, forceRefresh)}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let response = await request(false);
    if (response.status === 401) {
      await response.body?.cancel();
      response = await request(true);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`GitHub ${method} ${path} failed with HTTP ${response.status}.`), { status: response.status });
    }
    return response.status === 204 ? null : response.json();
  };
}

async function appJwt(appId, privateKeyPem) {
  if (!appId || !privateKeyPem) {
    throw new Error("ORG_MANAGER_APP_ID or ORG_MANAGER_APP_PRIVATE_KEY is not set");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: String(appId) }));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    privateKeyToPkcs8(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`));
  return `${header}.${claims}.${base64url(new Uint8Array(signature))}`;
}

export function privateKeyToPkcs8(pem) {
  const text = String(pem).replace(/\\n/g, "\n");
  const isPkcs1 = text.includes("BEGIN RSA PRIVATE KEY");
  const base64 = text.replace(/-----(BEGIN|END)[^-]*-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  if (!isPkcs1) {
    return der;
  }
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  const rsaAlgorithm = Uint8Array.of(0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00);
  return derElement(0x30, concat(version, rsaAlgorithm, derElement(0x04, der)));
}

function derElement(tag, content) {
  let length;
  if (content.length < 0x80) {
    length = [content.length];
  } else {
    const bytes = [];
    for (let n = content.length; n > 0; n >>= 8) {
      bytes.unshift(n & 0xff);
    }
    length = [0x80 | bytes.length, ...bytes];
  }
  return concat(Uint8Array.of(tag, ...length), content);
}

function concat(...parts) {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function base64url(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

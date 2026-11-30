const url = Deno.env.get('SUPABASE_URL');
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const encoder = new TextEncoder();
const loginPattern = /^[a-zа-яё0-9_.-]{3,40}$/u;
const actions = new Set(['profile', 'get', 'get_many', 'put', 'list', 'logout']);
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Cache-Control': 'no-store',
};

function json(value, status = 200) {
  return Response.json(value, { status, headers: cors });
}

async function rpc(name, params) {
  return fetch(url + '/rest/v1/rpc/' + name, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: 'Bearer ' + serviceKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(params),
  });
}

async function checkPassword(password, verifier) {
  const { salt, hash: expected } = verifier ?? {};
  if (typeof salt !== 'string' || typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) {
    return false;
  }
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: 310000,
  }, key, 256);
  let difference = 0;
  const hash = new Uint8Array(bits);
  for (let i = 0; i < hash.length; i++) {
    difference |= hash[i] ^ Number.parseInt(expected.slice(i * 2, i * 2 + 2), 16);
  }
  return difference === 0;
}

async function signIn(input) {
  const { login, password } = input;
  if (typeof login !== 'string' || !loginPattern.test(login) ||
      typeof password !== 'string' || !password || password.length > 1024) {
    return json({ message: 'Проверьте логин и пароль GradeBook.' }, 400);
  }
  const started = Date.now();
  const attempt = await rpc('gradebook_login_attempt', { p_login: login });
  if (!attempt.ok) throw Error('Login lookup failed');
  const verifier = await attempt.json();
  if (!(await checkPassword(password, verifier)) || typeof verifier.name !== 'string') {
    const delay = 250 - (Date.now() - started);
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    return json({ message: 'Не удалось войти. Проверьте логин и пароль или повторите попытку позже.' }, 401);
  }
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const session = await rpc('gradebook_login_session', { p_login: login, p_name: verifier.name, p_token: token });
  if (!session.ok) throw Error('Session creation failed');
  return json({ token, expiresAt: await session.json() });
}

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (request.method !== 'POST') return json({ message: 'Метод не поддерживается.' }, 405);
  const input = await request.json().catch(() => null);
  if (!input || typeof input !== 'object') return json({ message: 'Некорректный запрос.' }, 400);
  try {
    if (input.action === 'login') return await signIn(input);
    if (!actions.has(input.action)) return json({ message: 'Неизвестная операция.' }, 400);
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('Authorization') || '');
    if (!bearer) return json({ message: 'Сеанс истёк. Войдите снова.' }, 401);
    const result = await rpc('gradebook_login_action', {
      p_token: bearer[1], p_action: input.action, p_args: input.args ?? {},
    });
    const data = await result.json();
    if (result.ok) return json(data);
    if (data?.code === '42501' || data?.code === '22023') return json({ message: data.message }, result.status);
    throw Error('Journal request failed');
  } catch {
    return json({ message: 'Сервис входа GradeBook временно недоступен.' }, 503);
  }
});

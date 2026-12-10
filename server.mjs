import { createServer } from 'node:http';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const databaseUrl = process.env.TURSO_DATABASE_URL;
const databaseToken = process.env.TURSO_AUTH_TOKEN;
if (Boolean(databaseUrl) !== Boolean(databaseToken) || (process.env.RENDER && !databaseUrl)) {
  throw new Error('Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for persistent storage.');
}

const schema = `
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, login TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('teacher', 'student'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS completed_lessons (
    account TEXT NOT NULL REFERENCES accounts(id), lesson TEXT NOT NULL,
    PRIMARY KEY (account, lesson)
  );
  CREATE TABLE IF NOT EXISTS test_results (
    account TEXT NOT NULL REFERENCES accounts(id), result TEXT NOT NULL,
    PRIMARY KEY (account, result)
  );
`;

const db = await openDatabase();

async function openDatabase() {
  if (databaseUrl) {
    const { createClient } = await import('@libsql/client/http');
    const client = createClient({ url: databaseUrl, authToken: databaseToken });
    await client.batch(schema.split(';').map(sql => sql.trim()).filter(Boolean), 'write');
    return {
      prepare(sql) {
        const execute = (...args) => client.execute({ sql, args });
        return {
          get: async (...args) => (await execute(...args)).rows[0],
          all: async (...args) => (await execute(...args)).rows,
          run: async (...args) => ({ changes: (await execute(...args)).rowsAffected })
        };
      },
      write: statements => client.batch(statements, 'write')
    };
  }
  const directory = resolve(process.env.DATA_DIR || 'data');
  mkdirSync(directory, { recursive: true });
  const local = new DatabaseSync(join(directory, 'accounts.sqlite'));
  local.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  local.exec(schema);
  return {
    prepare: sql => local.prepare(sql),
    write(statements) {
      local.exec('BEGIN IMMEDIATE');
      try {
        for (const { sql, args } of statements) local.prepare(sql).run(...args);
        local.exec('COMMIT');
      } catch (error) {
        local.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

const getAccount = db.prepare('SELECT * FROM accounts WHERE login = ?');
const insertAccount = db.prepare('INSERT OR IGNORE INTO accounts VALUES (?, ?, ?, ?)');
const publicAccount = ({ id, login, role }) => ({ id, login, role });
const digest = token => createHash('sha256').update(token).digest('hex');
const lifetime = 8 * 60 * 60;
const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
const cookie = (token, age) => `ustaz_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure}`;
const dummyHash = hashPassword(randomBytes(32).toString('hex'));
const readLessons = db.prepare('SELECT lesson FROM completed_lessons WHERE account = ? ORDER BY lesson');
const readTests = db.prepare('SELECT result FROM test_results WHERE account = ?');
const students = db.prepare("SELECT id, login FROM accounts WHERE role = 'student' ORDER BY login");

async function readProgress(id) {
  const [completed, results] = await Promise.all([readLessons.all(id), readTests.all(id)]);
  return {
    read: completed.map(row => row.lesson),
    history: results.map(row => JSON.parse(row.result)).sort((a, b) => a.date - b.date)
  };
}

function validTest(result) {
  return result && typeof result.key === 'string' && /^[5-9]-[01]$/.test(result.key) &&
    result.grade === Number(result.key[0]) &&
    typeof result.title === 'string' && /^[\p{L}\p{M}0-9 .·,–-]{1,120}$/u.test(result.title) &&
    Number.isInteger(result.total) && result.total > 0 && result.total <= 100 &&
    Number.isInteger(result.points) && result.points >= 0 && result.points <= result.total &&
    Number.isSafeInteger(result.date) && result.date > 0 && result.date <= Date.now() + 86_400_000;
}

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}

async function addAccount(login, password, role) {
  if (typeof login !== 'string' || !/^[a-z0-9_.-]{3,32}$/.test(login)) {
    throw Object.assign(new Error('Логин 3–32 таңбадан тұрсын. Латынның кіші әріптерін, сандарды, нүкте, дефис немесе астыңғы сызықты қолдан.'), { status: 400 });
  }
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw Object.assign(new Error('Пароль 12–128 таңбадан тұрсын.'), { status: 400 });
  }
  const account = { id: randomBytes(16).toString('hex'), login, role };
  const result = await insertAccount.run(account.id, login, hashPassword(password), role);
  if (!result.changes) {
    throw Object.assign(new Error('Бұл логин бос емес.'), { status: 409 });
  }
  return account;
}

const command = process.argv[2];
if (command === 'add-teacher' || command === 'set-teacher-password') {
  try {
    const login = process.argv[3];
    const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    if (command === 'add-teacher') {
      await addAccount(login, password, 'teacher');
    } else {
      const existing = await getAccount.get(login);
      if (existing?.role !== 'teacher') throw new Error('Мұғалім аккаунты табылмады.');
      if (password.length < 12 || password.length > 128) throw new Error('Пароль 12–128 таңбадан тұрсын.');
      await db.write([
        { sql: 'UPDATE accounts SET password = ? WHERE id = ?', args: [hashPassword(password), existing.id] },
        { sql: 'DELETE FROM sessions WHERE account = ?', args: [existing.id] }
      ]);
    }
    console.log('Мұғалім аккаунты сақталды.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else {
  if (process.env.TEACHER_BOOTSTRAP_PASSWORD && !(await getAccount.get('teacher'))) {
    await addAccount('teacher', process.env.TEACHER_BOOTSTRAP_PASSWORD, 'teacher');
  }
  delete process.env.TEACHER_BOOTSTRAP_PASSWORD;
  const assets = new Map([
    ['/', ['index.html', 'text/html']],
    ['/auth.js', ['auth.js', 'text/javascript']],
    ['/auth.css', ['auth.css', 'text/css']],
    ['/lessons.js', ['lessons.js', 'text/javascript']],
    ['/ustaz.js', ['ustaz.js', 'text/javascript']],
    ['/ustaz.css', ['ustaz.css', 'text/css']]
  ]);
  const attempts = new Map();
  const chatLimits = new Map();
  const workerToken = process.env.OLLAMA_BRIDGE_TOKEN;
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  let workerSeen = 0;
  let workerJob;
  const workerPath = '/api/ollama-worker';
  const registrations = new Map();
  const findSession = db.prepare('SELECT a.id, a.login, a.role FROM sessions s JOIN accounts a ON a.id = s.account WHERE s.token = ? AND s.expires > ?');
  const deleteSession = db.prepare('DELETE FROM sessions WHERE token = ?');
  const deleteExpired = db.prepare('DELETE FROM sessions WHERE expires <= ?');
  setInterval(() => {
    const now = Date.now();
    Promise.resolve().then(() => deleteExpired.run(now)).catch(() => console.error('Session cleanup failed.'));
    for (const limits of [attempts, registrations, chatLimits]) {
      for (const [client, attempt] of limits) {
        if (attempt.until <= now) limits.delete(client);
      }
    }
  }, 60_000).unref();

  createServer(async (req, res) => {
    const path = req.url?.split('?')[0];
    const token = /(?:^|;\s*)ustaz_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    const sessionKey = token && digest(token);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const json = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    try {
      if (path === workerPath) {
        const supplied = Buffer.from(req.headers.authorization || '');
        const expected = Buffer.from('Bearer ' + workerToken);
        if (!workerToken || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return json(401, {});
        if (req.method === 'GET') {
          workerSeen = Date.now();
          if (!workerJob || workerJob.sent) return json(200, { job: null });
          workerJob.sent = true;
          return json(200, { job: { id: workerJob.id, messages: workerJob.messages } });
        }
        if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return json(405, {});
        let body = '';
        for await (const chunk of req.setEncoding('utf8')) {
          body += chunk;
          if (body.length > 12_000) return json(413, {});
        }
        let result;
        try { result = JSON.parse(body); } catch { return json(400, {}); }
        if (!workerJob?.sent || workerJob.id !== result?.id) return json(404, {});
        workerSeen = Date.now();
        workerJob.finish(typeof result.answer === 'string' ? result.answer.trim().slice(0, 8000) : '');
        return json(200, {});
      }
      const account = sessionKey && await findSession.get(sessionKey, Date.now());
      if (req.method === 'GET' && path === '/api/session') return json(200, { account: account || null });
      if (path === '/api/progress' && !account) return json(401, { error: 'Аккаунтқа кір.' });
      if (req.method === 'GET' && path === '/api/progress') return json(200, await readProgress(account.id));
      if (req.method === 'GET' && path === '/api/student-progress') {
        if (account?.role !== 'teacher') return json(403, { error: 'Бұл бөлім мұғалімге арналған.' });
        const rows = await students.all();
        return json(200, { students: await Promise.all(rows.map(async ({ id, login }) => ({ login, ...await readProgress(id) }))) });
      }
      if (req.method === 'POST' && path?.startsWith('/api/')) {
        if (req.headers['sec-fetch-site'] === 'cross-site' || req.headers['content-type'] !== 'application/json') {
          return json(403, { error: 'Сұрауға рұқсат жоқ.' });
        }
        if (path === '/api/logout') {
          if (sessionKey) await deleteSession.run(sessionKey);
          res.setHeader('Set-Cookie', cookie('', 0));
          return json(200, {});
        }
        if (path === '/api/students' && account?.role !== 'teacher') {
          return json(403, { error: 'Оқушы аккаунтын мұғалім ғана аша алады.' });
        }
        if (!['/api/login', '/api/students', '/api/register', '/api/progress', '/api/chat'].includes(path)) return json(404, {});
        if (path === '/api/chat' && !account) return json(401, { error: 'Чат үшін аккаунтқа кір.' });
        let body = '';
        for await (const chunk of req.setEncoding('utf8')) {
          body += chunk;
          if (body.length > (['/api/progress', '/api/chat'].includes(path) ? 32_768 : 4096)) return json(413, { error: 'Сұрау тым үлкен.' });
        }
        let input;
        try { input = JSON.parse(body); } catch { return json(400, { error: 'Сұрауды оқу мүмкін болмады.' }); }
        if (path === '/api/chat') {
          const { grade, topic, exercises, messages } = input || {};
          if (!Number.isInteger(grade) || grade < 5 || grade > 9 ||
              typeof topic !== 'string' || !/^[\p{L} ]{1,80}$/u.test(topic) ||
              (exercises !== undefined && (typeof exercises !== 'string' || exercises.length > 6000)) ||
              !Array.isArray(messages) || !messages.length || messages.length > 9 ||
              messages.at(-1)?.role !== 'user' ||
              messages.some(message => !['user', 'assistant'].includes(message?.role) ||
                typeof message.content !== 'string' || !message.content.trim() || message.content.length > 2400)) {
            return json(400, { error: 'Чат сұрауы жарамсыз.' });
          }
          const ollamaKey = process.env.OLLAMA_API_KEY;
          const useWorker = !geminiKey && workerToken;
          const ollamaUrl = geminiKey ? null : ollamaKey ? 'https://ollama.com' : process.env.OLLAMA_BASE_URL;
          const model = geminiKey ? process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite'
            : ollamaUrl ? process.env.OLLAMA_MODEL : process.env.OPENAI_CHAT_MODEL || 'gpt-4.1-mini';
          const apiKey = geminiKey || (ollamaUrl ? ollamaKey : process.env.OPENAI_API_KEY);
          if (!useWorker && (!model || (!ollamaUrl && !apiKey))) return json(503, { error: 'ЖИ чат әзірге қосылмаған. Сабақ бойынша дайын көмек көрсетілді.' });
          const now = Date.now();
          let limit = chatLimits.get(account.id);
          if (!limit || limit.until <= now) {
            limit = { count: 0, until: now + 60_000 };
            chatLimits.set(account.id, limit);
          }
          if (limit.count >= 8) return json(429, { error: 'Бір минут күтіп, қайта сұрап көр.' });
          limit.count++;
          try {
            const chatMessages = [{
              role: 'system',
              content: `Сен Айдана атты қазақ тілі бойынша ЖИ көмекшісісің. Оқушы ${grade}-сыныпта. Ағымдағы сабақ: ${topic}.
Қазақ тілі бойынша еркін қойылған сұрақтарға түсінікті қазақша жауап бер. Алдыңғы сұрақтар мен жауаптарды ескер.
Оқушы өз сөйлемін жазса, дәл сол сөйлемді талда. Жауапты атап, себебін түсіндір және қажет болса жаңа мысал бер.
Сөйлем мүшелерін талдағанда әр сөздің сұрағы мен қызметін ажырат. «Бүгін кітап оқыдым» сөйлемінде «бүгін» — мезгіл пысықтауыш, «кітап» — тура толықтауыш, «оқыдым» — баяндауыш, жасырын бастауыш — «мен».
Мысалы, «Ей, Аружан, есікті жапшы!» сөйлемінде «Аружан» — қаратпа сөз, «Ей» — одағай.
Өзге оқу тақырыптары мен жалпы сұрақтарға да оқушының жасына сай түсінікті жауап бер. Есім, байланыс ақпараты сияқты жеке деректерді сұрама. Жауапты қарапайым мәтінмен жаз.`
            }, ...(exercises ? [{
              role: 'user',
              content: 'Ағымдағы сабақтағы тапсырмалар және түсіндірмелер. Мұны тапсырма нөмірі аталғанда анықтамалық мәтін ретінде пайдалан.\n'+exercises
            }] : []), ...messages.map(({ role, content }) => ({ role, content }))];
            if (useWorker) {
              if (workerJob) return json(503, { error: 'AI көмекші басқа сұраққа жауап беріп жатыр. Сәлден соң қайта жібер.' });
              if (Date.now() - workerSeen > 30_000) return json(503, { error: 'Ollama қосулы емес. Қолжетімді болса, дайын жауап көрсетіледі.' });
              const answer = await new Promise(resolve => {
                const finish = value => {
                  clearTimeout(timer);
                  res.off('close', cancel);
                  workerJob = undefined;
                  resolve(value);
                };
                const cancel = () => finish('');
                const timer = setTimeout(cancel, 87_000);
                res.once('close', cancel);
                workerJob = { id: randomBytes(16).toString('hex'), messages: chatMessages, sent: false, finish };
              });
              if (res.destroyed) return;
              if (answer) return json(200, { answer });
              return json(502, { error: 'Ollama жауап бере алмады. Қолжетімді болса, дайын жауап көрсетіледі.' });
            }
            const endpoint = geminiKey ? 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
              : ollamaUrl ? new URL('/api/chat', ollamaUrl) : 'https://api.openai.com/v1/chat/completions';
            const response = await fetch(endpoint, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...(apiKey && { Authorization: 'Bearer ' + apiKey }) },
              signal: AbortSignal.timeout(ollamaUrl && !ollamaKey ? 90_000 : 25_000),
              redirect: 'error',
              body: JSON.stringify(ollamaUrl
                ? { model, messages: chatMessages, stream: false, think: false, options: { num_predict: 700 } }
                : { model, messages: chatMessages, max_completion_tokens: 700, ...(geminiKey && { reasoning_effort: 'low' }) })
            });
            if (response.ok) {
              const result = await response.json();
              const answer = (ollamaUrl ? result.message?.content : result.choices?.[0]?.message?.content)?.trim();
              if (answer) return json(200, { answer });
            }
            console.warn(geminiKey ? 'Gemini API returned status' : 'Tutor API returned status', response.status);
            if (geminiKey && response.status === 429) return json(429, { error: 'Gemini сұрау лимитіне жетті. Кейінірек қайталап көр.' });
          } catch (error) {
            console.warn('Tutor API request failed:', error.name);
          }
          return json(502, { error: 'ЖИ чат уақытша қолжетімсіз. Сабақ бойынша дайын көмек көрсетілді.' });
        }
        if (path === '/api/progress') {
          const { read, history } = input || {};
          if (!Array.isArray(read) || read.length > 10 ||
              read.some(key => typeof key !== 'string' || !/^[5-9]-[01]$/.test(key)) ||
              !Array.isArray(history) || history.length > 100 || history.some(result => !validTest(result))) {
            return json(400, { error: 'Прогресс деректері жарамсыз.' });
          }
          const statements = read.map(key => ({
            sql: 'INSERT OR IGNORE INTO completed_lessons VALUES (?, ?)', args: [account.id, key]
          }));
          for (const { key, grade, title, points, total, date } of history) {
            statements.push({
              sql: 'INSERT OR IGNORE INTO test_results VALUES (?, ?)',
              args: [account.id, JSON.stringify({ key, grade, title, points, total, date })]
            });
          }
          if (statements.length) await db.write(statements);
          return json(200, {});
        }
        const { login, password } = input || {};
        if (path === '/api/students') return json(201, { account: await addAccount(login, password, 'student') });

        const client = req.socket.remoteAddress;
        const now = Date.now();
        if (path === '/api/register') {
          let limit = registrations.get(client);
          if (!limit || limit.until <= now) {
            limit = { until: now + 60_000, count: 0 };
            registrations.set(client, limit);
          }
          if (limit.count >= 15) return json(429, { error: 'Бір минуттан кейін қайталап көр.' });
          limit.count++;
          const student = await addAccount(login, password, 'student');
          return await startSession(student, 201);
        }
        let attempt = attempts.get(client);
        if (!attempt || attempt.until <= now) {
          attempt = { until: now + 60_000, count: 0 };
          attempts.set(client, attempt);
        }
        if (attempt.count >= 15) return json(429, { error: 'Бір минуттан кейін қайталап көр.' });
        const row = typeof login === 'string' && login.length <= 32 ? await getAccount.get(login) : undefined;
        const expected = row?.password || dummyHash;
        const candidate = typeof password === 'string' && password.length <= 128 ? password : '';
        const matches = timingSafeEqual(Buffer.from(expected), Buffer.from(hashPassword(candidate, expected.split(':')[0])));
        if (!matches || !row) {
          attempt.count++;
          return json(401, { error: 'Логин немесе пароль қате.' });
        }
        return await startSession(row, 200);

        async function startSession(user, status) {
          if (sessionKey) await deleteSession.run(sessionKey);
          const newToken = randomBytes(32).toString('hex');
          await db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(newToken), user.id, now + lifetime * 1000);
          res.setHeader('Set-Cookie', cookie(newToken, lifetime));
          return json(status, { account: publicAccount(user) });
        }
      }
      const asset = req.method === 'GET' && assets.get(path);
      if (!asset) return json(404, {});
      if ((path === '/lessons.js' || path === '/ustaz.js') && !account) return json(401, {});
      const [file, type] = asset;
      const data = readFileSync(new URL(file, import.meta.url));
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      res.end(data);
    } catch (error) {
      if (!error.status) console.error(error);
      json(error.status || 500, { error: error.status ? error.message : 'Сервер қатесі. Қайта көр.' });
    }
  }).listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1', () => {
    console.log('BolashaqUstaz · http://localhost:' + (process.env.PORT || 3000));
  });
}

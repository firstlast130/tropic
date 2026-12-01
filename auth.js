const loginForm = document.querySelector('#login-form');
const registerForm = document.querySelector('#register-form');
const registerToggle = document.querySelector('#register-toggle');
const accountBar = document.querySelector('#account-bar');
const accountPanel = document.querySelector('#account-panel');

async function authRequest(path, data) {
  const options = data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  };
  const response = await fetch('api/' + path, options);
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('Кіру серверіне қосылу мүмкін болмады.');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Сұрау орындалмады.');
  return result;
}

function handleAccountForm(form, onSubmit) {
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    const status = form.querySelector('[role="status"]');
    status.textContent = '';
    button.disabled = true;
    try {
      await onSubmit(Object.fromEntries(new FormData(form)));
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
}

function loadLearningScript(file) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = file;
    script.onload = resolve;
    script.onerror = () => reject(new Error('Сабақтарды жүктеу мүмкін болмады. Бетті жаңарт.'));
    document.head.append(script);
  });
}

let progressSync = Promise.resolve();
const progressStatus = document.createElement('span');
progressStatus.setAttribute('role', 'status');

function syncProgress(data) {
  progressSync = progressSync.catch(() => {}).then(async () => {
    try {
      await authRequest('progress', data);
      progressStatus.textContent = '';
    } catch (error) {
      progressStatus.textContent = 'Прогресті серверге жіберу мүмкін болмады. Бетті жаңартып көр.';
      throw error;
    }
  });
  progressSync.catch(() => {});
  return progressSync;
}

async function loadProgress(account) {
  const prefix = 'ustaz.' + account.id + '.';
  const cached = key => {
    try { return JSON.parse(localStorage.getItem(prefix + key)) ?? []; } catch { return []; }
  };
  try {
    let progress = await authRequest('progress');
    const testKey = ({ key, grade, title, points, total, date }) => JSON.stringify([key, grade, title, points, total, date]);
    const savedTests = new Set(progress.history.map(testKey));
    const localRead = cached('read').filter(key => !progress.read.includes(key));
    const localHistory = cached('history').filter(result => !savedTests.has(testKey(result)));
    if (localRead.length) await syncProgress({ read: localRead, history: [] });
    for (let i = 0; i < localHistory.length; i += 100) {
      await syncProgress({ read: [], history: localHistory.slice(i, i + 100) });
    }
    if (localRead.length || localHistory.length) progress = await authRequest('progress');
    localStorage.setItem(prefix + 'read', JSON.stringify(progress.read));
    localStorage.setItem(prefix + 'history', JSON.stringify(progress.history));
  } catch {
    progressStatus.textContent = 'Прогресті сервермен синхрондау мүмкін болмады. Бетті жаңартып көр.';
  }
}

function addStudentProgressPanel() {
  const panel = document.querySelector('#student-progress');
  const list = panel.querySelector('.student-list');
  const toggle = document.createElement('button');
  toggle.className = 'primary';
  toggle.textContent = 'Оқушылар прогресі';
  toggle.setAttribute('aria-controls', panel.id);
  toggle.setAttribute('aria-expanded', 'false');
  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) refresh();
  };
  const reload = panel.querySelector('button');
  reload.onclick = refresh;
  accountBar.append(toggle);

  async function refresh() {
    reload.disabled = true;
    list.textContent = 'Жүктелуде…';
    try {
      const { students } = await authRequest('student-progress');
      list.replaceChildren();
      if (!students.length) list.textContent = 'Әлі ешбір оқушы тіркелмеген.';
      for (const student of students) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = student.login + ' · ' + student.read.length + ' сабақ · ' + student.history.length + ' тест';
        details.append(summary);
        const completed = document.createElement('p');
        completed.textContent = student.read.length
          ? 'Оқылған сабақтар: ' + student.read.map(key => {
            const [grade, alternate] = key.split('-');
            const title = alternate === '1' ? 'Қаратпа сөз' : lessons.find(lesson => lesson[0] === Number(grade))[2];
            return grade + '-сынып · ' + title;
          }).join(', ')
          : 'Оқылған сабақ әлі жоқ.';
        details.append(completed);
        const results = document.createElement('ul');
        for (const result of [...student.history].reverse()) {
          const item = document.createElement('li');
          item.textContent = result.grade + '-сынып · ' + result.title + ' · ' +
            result.points + '/' + result.total + ' · ' + new Date(result.date).toLocaleString('kk-KZ');
          results.append(item);
        }
        if (results.childElementCount) details.append(results);
        list.append(details);
      }
    } catch (error) {
      list.textContent = error.message;
    } finally {
      reload.disabled = false;
    }
  }
}

async function openAccount(account) {
  window.ustazAccount = account;
  await loadProgress(account);
  await loadLearningScript('lessons.js');
  await loadLearningScript('ustaz.js');

  const identity = document.createElement('span');
  identity.textContent = (account.role === 'teacher' ? 'Мұғалім' : 'Оқушы') + ' · ' + account.login;
  accountBar.append(identity);
  if (account.role === 'teacher') {
    accountPanel.innerHTML = `<h2>Оқушы аккаунтын ашу</h2>
      <form>
        <label>Логин <input name="login" required pattern="[a-z0-9_.\\-]{3,32}" autocomplete="off"></label>
        <label>Пароль <input type="password" name="password" required minlength="12" maxlength="128" autocomplete="new-password"></label>
        <button class="primary" type="submit">Аккаунт ашу</button>
        <p role="status"></p>
      </form>`;
    const form = accountPanel.querySelector('form');
    handleAccountForm(form, async data => {
      const result = await authRequest('students', data);
      form.reset();
      form.querySelector('[role="status"]').textContent = result.account.login + ' аккаунты ашылды.';
    });
    const toggle = document.createElement('button');
    toggle.className = 'primary';
    toggle.textContent = 'Оқушы қосу';
    toggle.setAttribute('aria-controls', 'account-panel');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.onclick = () => {
      accountPanel.hidden = !accountPanel.hidden;
      toggle.setAttribute('aria-expanded', String(!accountPanel.hidden));
      if (!accountPanel.hidden) form.elements.login.focus();
    };
    accountBar.append(toggle);
    addStudentProgressPanel();
  }
  const logout = document.createElement('button');
  logout.className = 'primary';
  logout.textContent = 'Шығу';
  const logoutStatus = document.createElement('span');
  logoutStatus.setAttribute('role', 'status');
  logout.onclick = async () => {
    logout.disabled = true;
    logoutStatus.textContent = '';
    try {
      await progressSync.catch(() => {});
      await authRequest('logout', {});
      location.replace(location.pathname);
    } catch (error) {
      logoutStatus.textContent = error.message;
      logout.disabled = false;
    }
  };
  accountBar.append(logout, logoutStatus, progressStatus);
  accountBar.hidden = false;
}

handleAccountForm(loginForm, async credentials => {
  const { account } = await authRequest('login', credentials);
  loginForm.reset();
  await openAccount(account);
});

handleAccountForm(registerForm, async credentials => {
  const { account } = await authRequest('register', credentials);
  registerForm.reset();
  await openAccount(account);
});

registerToggle.onclick = () => {
  const registering = registerForm.hidden;
  registerForm.hidden = !registering;
  loginForm.hidden = registering;
  registerToggle.textContent = registering ? 'Кіру бетіне қайту' : 'Оқушы ретінде тіркелу';
  registerToggle.setAttribute('aria-expanded', String(registering));
  (registering ? registerForm : loginForm).elements.login.focus();
};

const loginControls = [loginForm.querySelector('button'), registerToggle];
loginControls.forEach(control => { control.disabled = true; });
authRequest('session').then(async ({ account }) => {
  if (account) await openAccount(account);
}).catch(error => {
  loginForm.querySelector('[role="status"]').textContent = error.message;
}).finally(() => {
  loginControls.forEach(control => { control.disabled = false; });
});

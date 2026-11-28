import {randomUUID, timingSafeEqual} from 'node:crypto';
import {getStore} from '@netlify/blobs';
import tasks from '../../private/tasks.json' with {type:'json'};

const key = 'BACBBEAFCABCDAFCBCACCADB';
const allowed = tasks.flatMap(([, , , questions, letters]) =>
  questions.map(question => letters || 'ABCDEF'.slice(0, question.length - 1)));
const headers = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const json = (value, status = 200) => Response.json(value,{status,headers});
const score = answers => answers.reduce((total,answer,i) => total + Number(answer === key[i]),0);
function state(attempt, now) {
  return {now, deadline:attempt.deadline, answers:attempt.answers,
    done:!!attempt.finished, tasks:attempt.finished ? undefined : tasks};
}
function validPassword(request) {
  const secret = process.env.REPORT_PASSWORD;
  const auth = request.headers.get('authorization');
  if (!secret || secret.length < 16 || !auth?.startsWith('Basic ')) return false;
  const received = Buffer.from(auth.slice(6),'base64');
  const expected = Buffer.from('teacher:'+secret);
  return received.length === expected.length && timingSafeEqual(received,expected);
}
function csvCell(value) {
  const str = String(value ?? '').replace(/[\r\n\t]/g,' ');
  const safe = /^\s*[=+@-]/.test(str) ? "'"+str : str;
  return '"'+safe.replaceAll('"','""')+'"';
}
const formatTime = new Intl.DateTimeFormat('uk-UA',{
  dateStyle:'short',timeStyle:'medium',timeZone:'Europe/Kyiv'
});
async function report(store, now) {
  const output = [['Прізвище','Ім’я','Клас','Бал із 24','Початок','Здача','Виходи з вкладки','Відповіді 1–24']];
  for await (const {blobs} of store.list({paginate:true})) {
    for (let i = 0; i < blobs.length; i += 12) {
      const records = await Promise.all(blobs.slice(i,i+12).map(({key}) => store.get(key,{type:'json'})));
      for (const item of records) {
        if (!item || (!item.finished && now < item.deadline)) continue;
        output.push([item.last,item.first,item.form,score(item.answers),formatTime.format(item.started),
          formatTime.format(item.finished || item.deadline),item.tabEvents.length,item.answers.map(a=>a||'–').join(' ')]);
      }
    }
  }
  return new Response('\uFEFF'+output.map(row=>row.map(csvCell).join(';')).join('\r\n'),{headers:{
    ...headers,'Content-Type':'text/csv; charset=utf-8',
    'Content-Disposition':'attachment; filename="LanguAge-Grade4-results.csv"'
  }});
}
export default async function handler(request) {
  const route = new URL(request.url).pathname.split('/').pop();
  const now = Date.now();
  const opens = Date.parse(process.env.TEST_START || '2026-11-28T21:45:00+02:00');
  if (!Number.isFinite(opens)) return json({error:'Перевірте дату відкриття.'},503);
  if (request.method === 'GET' && route === 'status') return json({opens,now});
  try {
    if (request.method === 'GET' && route === 'results') {
      if (!validPassword(request)) return new Response('Доступ для організатора.',{status:401,headers:{
        ...headers,'WWW-Authenticate':'Basic realm="LanguAge Challenge"','Content-Type':'text/plain; charset=utf-8'
      }});
      return await report(getStore({name:'langu-age-grade4',consistency:'strong'}),now);
    }
    if (request.method !== 'POST' || !['start','attempt'].includes(route)) return json({error:'Сторінку не знайдено.'},404);
    if (now < opens) return json({error:'Тест ще не відкрито.'},403);
    const raw = await request.text();
    if (raw.length > 12000) return json({error:'Запит надто великий.'},413);
    let body;
    try { body = JSON.parse(raw); } catch { return json({error:'Некоректні дані.'},400); }
    if (!body || typeof body !== 'object') return json({error:'Некоректні дані.'},400);
    const store = getStore({name:'langu-age-grade4',consistency:'strong'});
    if (route === 'start') {
      const fields = [body.first,body.last,body.form].map(value=>typeof value === 'string' ? value.trim() : '');
      if (body.agree !== 'on' || fields.some(value=>!value || value.length>70)) {
        return json({error:'Заповни всі поля й підтвердь правила.'},400);
      }
      const id = randomUUID();
      const attempt = {first:fields[0],last:fields[1],form:fields[2],started:now,
        deadline:now+45*60000,answers:Array(24).fill(''),tabEvents:[]};
      await store.setJSON(id,attempt);
      return json({id,...state(attempt,now)});
    }
    const id = body.id;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return json({error:'Спробу не знайдено.'},404);
    for (let retry=0;retry<4;retry++) {
      const found = await store.getWithMetadata(id,{type:'json'});
      if (!found) return json({error:'Спробу не знайдено.'},404);
      const attempt = found.data;
      const checked = Date.now();
      if (attempt.finished) return json(state(attempt,checked));
      if (checked >= attempt.deadline) {
        attempt.finished = attempt.deadline;
      } else {
        const answers = body.answers;
        if (Array.isArray(answers) && answers.length === 24 && answers.every((a,i)=>
          a === '' || (typeof a === 'string' && a.length === 1 && allowed[i].includes(a)))) attempt.answers = answers;
        if (body.tab === true && attempt.tabEvents.length < 300) attempt.tabEvents.push(checked);
        if (body.finish === true) attempt.finished = checked;
      }
      if (checked < attempt.deadline && !body.answers && !body.tab && !body.finish) return json(state(attempt,checked));
      const saved = await store.setJSON(id,attempt,{onlyIfMatch:found.etag});
      if (saved.modified) return json(state(attempt,checked));
    }
    return json({error:'Збереження зайняте. Спробуй ще раз.'},409);
  } catch (error) {
    console.error(error.message);
    return json({error:'Не вдалося зберегти дані. Спробуй ще раз або звернися до вчителя.'},500);
  }
}

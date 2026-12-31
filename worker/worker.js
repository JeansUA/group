// 그룹 신청 페이지 → 디스코드 알림 중간 서버 (Cloudflare Worker)
//
// 페이지는 "이 모집에 변동이 있었다"는 사실(모집 id)만 알려 준다.
// 이 서버가 데이터베이스에서 그 모집을 직접 읽어, 지난번에 본 상태와 비교해서
// 달라진 점만 디스코드에 올린다. 그래서 변동이 없으면 아무 글도 올라가지 않는다.
//
// 필요한 설정 (Cloudflare 대시보드):
//   - 비밀 값  DISCORD_WEBHOOK : 디스코드 채널의 웹훅 주소
//   - KV 바인딩 STATE           : 지난번 상태를 기억해 두는 저장소

const ALLOWED_ORIGIN = 'https://jeansua.github.io';
const PROJECT = 'grouping-e1324';
const API_KEY = 'AIzaSyBpcnHuTSNixJnjwDppp0iN-PUdVIb84u4'; // 페이지에도 공개된 식별값
const DOC_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/attendance/`;
const ROLE_NAMES = {
  priest: '직자',
  bard: '바드',
  knightbard: '기사/바드',
  bardknight: '바드/기사',
  magedeal: '법사/격수',
  deal: '격수',
  knight: '기사',
  mage: '법사',
};
const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
const KEEP_SECONDS = 14 * 24 * 3600;

const cors = (origin) => ({
  'Access-Control-Allow-Origin': origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
});
const reply = (status, body, origin) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors(origin) } });

// Firestore REST 값 → 일반 값
function plain(v) {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, plain(x)]));
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(plain);
  return null;
}

async function readGroup(id) {
  const res = await fetch(`${DOC_BASE}${id}?key=${API_KEY}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('db ' + res.status);
  const doc = plain({ mapValue: { fields: (await res.json()).fields || {} } });
  return doc.type === 'group' ? doc : null;
}

// 비교와 메시지에 쓰는 값만 추린다.
function snapshot(g) {
  const slots = {};
  for (const [k, s] of Object.entries(g.slots || {}))
    slots[k] = { role: String(s?.role || ''), name: String(s?.name || '').slice(0, 24), cls: String(s?.cls || '').slice(0, 2) };
  return {
    place: String(g.place || '').slice(0, 20),
    dan: Number(g.dan) || 0,
    pull: g.pull === 1 ? 1 : 2,
    date: String(g.date || ''),
    time: String(g.time || ''),
    // 연탐은 탐마다 문서가 따로다. series가 있을 때만 몇 탐인지 표시한다.
    round: g.series ? Math.min(6, Math.max(1, Number(g.round) || 1)) : 0,
    leader: String(g.leader || '').slice(0, 24),
    createdAt: Number(g.createdAt) || 0,
    slots,
  };
}

const kstDate = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
function dayLabel(date, now) {
  if (date === kstDate(now)) return '오늘';
  if (date === kstDate(now + 24 * 3600 * 1000)) return '내일';
  const [y, m, d] = date.split('-').map(Number);
  if (!y || !m || !d) return date;
  return `${m}/${d} (${DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
}
const timeLabel = (t) => (t === 'moba' ? '모바출' : t);
const slotKeys = (s) => Object.keys(s.slots).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
const members = (s) => slotKeys(s).map((k) => s.slots[k].name).filter(Boolean);
const count = (s) => `${members(s).length}/${slotKeys(s).length}`;
function title(s, now) {
  const pull = s.place !== '멘크마' ? '' : s.pull === 1 ? ' 한몰' : ' 두몰';
  return `**${s.place} ${s.dan}단${pull}${s.round ? ` ${s.round}탐` : ''}** · ${dayLabel(s.date, now)} ${timeLabel(s.time)}`;
}

// 지난 상태(prev)와 지금 상태(cur)를 비교해 디스코드에 올릴 줄들을 만든다.
function describe(prev, cur, now) {
  if (!prev && !cur) return [];
  if (!prev) {
    // 처음 보는 모집. 방금 만든 것만 "새 모집"으로 알리고, 오래된 것은 조용히 기억만 한다.
    // 연탐의 2탐부터는 1탐이 대표로 알리므로 조용히 기억만 한다.
    if (now - cur.createdAt > 5 * 60 * 1000 || cur.round > 1) return [];
    const lines = [`🆕 새 모집 ${title(cur, now)} — 그룹장 ${cur.leader || '미정'} (${count(cur)})`];
    return lines;
  }
  if (!cur) {
    const who = members(prev);
    if (prev.round > 1 && !who.length) return [];
    return [`🗑️ 모집 삭제 ${title(prev, now)}` + (who.length ? ` — 신청자: ${who.join(', ')}` : '')];
  }
  const head = title(cur, now);
  const lines = [];
  const changed = [];
  if (prev.place !== cur.place) changed.push(`사냥터 ${prev.place} → ${cur.place}`);
  if (prev.dan !== cur.dan) changed.push(`단수 ${prev.dan}단 → ${cur.dan}단`);
  if (prev.pull !== cur.pull && cur.place === '멘크마') changed.push(cur.pull === 1 ? '한몰로 변경' : '두몰로 변경');
  if (prev.date !== cur.date) changed.push(`날짜 ${dayLabel(prev.date, now)} → ${dayLabel(cur.date, now)}`);
  if (prev.time !== cur.time) changed.push(`시간 ${timeLabel(prev.time)} → ${timeLabel(cur.time)}`);
  if (prev.leader !== cur.leader) changed.push(`그룹장 ${prev.leader || '미정'} → ${cur.leader || '미정'}`);
  // 일정·구성 변경은 연탐 전체에 한꺼번에 적용되므로 1탐(또는 단독 모집)만 대표로 알린다.
  if (changed.length && cur.round <= 1) lines.push(`✏️ 모집 변경 ${head} — ${changed.join(', ')}`);

  for (const k of slotKeys(cur)) {
    const before = prev.slots[k]?.name || '';
    const after = cur.slots[k].name;
    if (before === after) continue;
    const role = ROLE_NAMES[cur.slots[k].role] || cur.slots[k].role;
    const cls = cur.slots[k].cls ? `(${cur.slots[k].cls})` : '';
    if (!before) lines.push(`➕ ${head} — ${after} 님이 ${role}${cls} 자리에 신청 (${count(cur)})`);
    else if (!after) lines.push(`➖ ${head} — ${before} 님이 ${role} 자리에서 빠짐 (${count(cur)})`);
    else lines.push(`🔁 ${head} — ${role} 자리 ${before} → ${after} (${count(cur)})`);
  }
  const full = (s) => slotKeys(s).length > 0 && members(s).length === slotKeys(s).length;
  if (!full(prev) && full(cur)) lines.push(`✅ 마감 ${head} — ${members(cur).join(', ')}`);
  return lines;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== 'POST') return reply(405, { error: 'POST only' }, origin);
    if (origin !== ALLOWED_ORIGIN) return reply(403, { error: 'origin' }, origin);
    if (!env.DISCORD_WEBHOOK || !env.STATE) return reply(500, { error: 'not configured' }, origin);

    let id;
    try {
      id = (await request.json()).id;
    } catch {
      return reply(400, { error: 'json' }, origin);
    }
    if (typeof id !== 'string' || !/^g_[A-Za-z0-9_]{1,40}$/.test(id)) return reply(400, { error: 'id' }, origin);

    const now = Date.now();
    const key = 'g:' + id;
    let cur, prev;
    try {
      const doc = await readGroup(id);
      cur = doc && snapshot(doc);
      prev = await env.STATE.get(key, 'json');
    } catch (e) {
      return reply(502, { error: String(e.message || e) }, origin);
    }

    const lines = describe(prev, cur, now);
    // 상태부터 저장해서, 같은 변동을 두 번 알리지 않게 한다.
    if (cur) await env.STATE.put(key, JSON.stringify(cur), { expirationTtl: KEEP_SECONDS });
    else if (prev) await env.STATE.delete(key);

    if (lines.length) {
      const res = await fetch(env.DISCORD_WEBHOOK, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // 닉네임에 @everyone 등을 넣어도 호출되지 않게 멘션을 모두 끈다.
        body: JSON.stringify({ content: lines.join('\n').slice(0, 1900), allowed_mentions: { parse: [] } }),
      });
      if (!res.ok) return reply(502, { error: 'discord ' + res.status }, origin);
    }
    return reply(200, { sent: lines.length }, origin);
  },
};

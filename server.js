'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const os = require('node:os');
const { performance } = require('node:perf_hooks');

const html = fs.readFileSync(path.join(__dirname, 'index.html'));
const rulesSource = html.toString().match(/<script id="game-rules">([\s\S]*?)<\/script>/)[1];
const rules = vm.runInNewContext(rulesSource + '\nGameRules;', {}, { filename: 'index.html#game-rules' });

function compact(state) {
  return { ...state, players: state.players.map(p => [
    p.id, p.x, p.z, p.yaw, p.pitch, p.v, p.room,
    Number(p.alive) | (Number(p.finished) << 1) | (Number(p.bot) << 2) | (Number(p.gender === 'female') << 3), p.reason, p.pending, p.outRound, p.name,p.hp,p.fx,p.hit,p.dev
  ]) };
}
function createHost({ fast = false, random = () => crypto.randomInt(0x1000000) / 0x1000000 } = {}) {
  const rooms = new Map();
  const sessions = new Map();
  function advance(room) {
    const now = performance.now();
    room.game.advance((now - room.updated) / 1000);
    room.updated = now;
  }
  function leave(client) {
    if (!sessions.delete(client.key)) return;
    const room = client.room;
    advance(room);
    room.game.remove(client.id);
    room.clients.delete(client);
    if (client.stream) client.stream.end();
    if (!room.clients.size) rooms.delete(room.code);
  }
  function reply(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  }
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && ['/', '/index.html'].includes(url.pathname)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(html);
      }
      if (req.method === 'GET' && url.pathname === '/health') return reply(res, 200, { ok:true, fast });
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const c = sessions.get(url.searchParams.get('key'));
        if (!c) return reply(res, 401, { error:'접속 시간이 만료되었습니다.' });
        if (c.stream) c.stream.end();
        res.writeHead(200, {
          'Content-Type':'text/event-stream', 'Cache-Control':'no-cache, no-transform',
          'Connection':'keep-alive', 'X-Accel-Buffering':'no'
        });
        c.stream = res; c.disconnected = null;
        res.write('retry: 750\ndata: ' + JSON.stringify(compact({...c.room.game.snapshot(),chat:c.room.game.player(c.id).dev?c.room.chat:[]})) + '\n\n');
        res.on('close', () => {
          if (c.stream !== res) return;
          c.stream = null; c.disconnected = performance.now(); c.room.game.setInput(c.id, {});
        });
        return;
      }
      if (req.method !== 'POST' || !url.pathname.startsWith('/api/')) return reply(res, 404, { error:'없는 주소입니다.' });
      if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return reply(res, 403, { error:'같은 서버 주소에서 접속하세요.' });
      let body = '';
      for await (const chunk of req) {
        body += chunk.toString();
        if (body.length > 2048) return reply(res, 413, { error:'요청이 너무 큽니다.' });
      }
      const data = JSON.parse(body || '{}');
      if (!data || typeof data !== 'object') return reply(res, 400, {error:'잘못된 요청입니다.'});
      if (url.pathname === '/api/join') {
        const code = rules.roomCode(data.code);
        if (!code) return reply(res, 400, { error:'방 코드는 영문·숫자 3~10자리입니다.' });
        let room = rooms.get(code);
        if (!room) room = { code, game:new rules.Game({ fast, random }), clients:new Set(), updated:performance.now() };
        advance(room);
        const normalized = rules.normalize(data.number);
        if (['019','003','014'].includes(normalized) && data.password !== '19314') return reply(res, 403, { error:'관리자 번호는 비밀번호가 필요합니다.' });
        room.game.chat = room.chat || [];
        const id = room.game.join(data.number, data.gender, false, data.name);
        const key = crypto.randomBytes(24).toString('hex');
        const c = { key, id, room, stream:null, seq:-1, inputAt:0, disconnected:performance.now() };
        rooms.set(code, room); sessions.set(key, c); room.clients.add(c);
        return reply(res, 201, { id, key, code, state:compact({...room.game.snapshot(),chat:[]}) });
      }
      const key = (req.headers.authorization || '').replace(/^Bearer /, '') || data.key;
      const c = sessions.get(key);
      if (!c) return reply(res, 401, { error:'접속 시간이 만료되었습니다. 로비에서 다시 입장하세요.' });
      advance(c.room);
      const game = c.room.game;
      game.chat = c.room.chat || [];
      switch (url.pathname) {
        case '/api/vote':
          if (!game.vote(c.id, data.choice)) return reply(res, 409, { error:'투표할 수 없습니다.' });
          break;
        case '/api/secret':
          if (!['019','003','014'].includes(c.id)) return reply(res, 403, { error:'관리자 번호만 사용할 수 있습니다.' });
          if(data.key==='SKIP-19314'&&['race','glass'].includes(game.phase)){game.pauseUntil=0;game.route(0);}
          else if (data.key === 'FLY-19314') { const p=game.player(c.id); p.invincible=true; p.fly=true; game.message='무적·비행 비밀키 활성화'; game.event++; }
          else return reply(res, 403, { error:'비밀키가 올바르지 않습니다.' });
          break;
        case '/api/chat':
          if (!['019','003','014'].includes(c.id)) return reply(res, 403, { error:'관리자 3명만 채팅할 수 있습니다.' });
          if (!c.room.chat) c.room.chat=[];
          c.room.chat.push({id:c.id,name:game.player(c.id)?.name||c.id,text:String(data.text||'').slice(0,200),at:Date.now()}); c.room.chat=c.room.chat.slice(-30); game.event++;
          break;
        case '/api/input':
          if (Number.isSafeInteger(data.seq) && data.seq > c.seq) {
            c.seq = data.seq; c.inputAt = performance.now(); game.setInput(c.id, data);
          }
          break;
        case '/api/start':
          if (c.id !== '019') return reply(res, 403, { error:'019 관리자만 시작할 수 있습니다.' });
          game.start(c.id);
          break;
        case '/api/press':
          if (!game.press(c.id)) return reply(res, 409, { error:'버튼을 누를 차례가 아닙니다.' });
          break;
        case '/api/leave':
          leave(c);
          break;
        default: return reply(res, 404, { error:'없는 주소입니다.' });
      }
      return reply(res, 200, { ok:true });
    } catch (error) {
      return reply(res, 400, { error:error instanceof SyntaxError ? '요청 형식을 확인하세요.' : error.message });
    }
  });
  let lastBroadcast = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    for (const c of sessions.values()) {
      if (c.disconnected !== null && now-c.disconnected>15000) { leave(c); continue; }
      if (c.inputAt && now-c.inputAt>1100) {
        const p = c.room.game.player(c.id);
        if (p) c.room.game.setInput(c.id, { yaw:p.yaw, pitch:p.pitch });
        c.inputAt=0;
      }
    }
    for (const room of rooms.values()) {
      advance(room);
      if (now-lastBroadcast < 75) continue;
      const snapshot=compact(room.game.snapshot());
      const frame='data: '+JSON.stringify({...snapshot,chat:[]})+'\n\n';
      for (const c of room.clients) {
        if (c.stream && c.stream.writableLength < 32768) c.stream.write(room.game.player(c.id)?.dev?'data: '+JSON.stringify(snapshot)+'\n\n':frame);
      }
    }
    if (now-lastBroadcast>=75) lastBroadcast=now;
  }, 25);
  timer.unref();
  server.on('close', () => clearInterval(timer));
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const fast = process.argv.includes('--test-time');
  const server = createHost({ fast });
  server.on('error', error => { console.error('서버를 열 수 없습니다.', error.message); process.exitCode = 1; });
  server.listen(port, '0.0.0.0', () => {
    console.log('코딩어 게임 · ' + (fast ? '시간 단축 테스트' : '기본 경기') + '\n운영 PC  http://localhost:' + port);
    for (const list of Object.values(os.networkInterfaces())) for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) console.log('같은 Wi-Fi  http://' + n.address + ':' + port);
    }
  });
}
module.exports = { createHost, rules };

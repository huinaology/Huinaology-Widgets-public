// 위젯 업데이트 도구. 공식 저장소의 최신 파일을 구매자 저장소에 적용한다.
// 아래 결과 문구를 바꾸면 구매자용 업데이트 안내의 문구도 같이 고친다.
// 원칙: 구매자가 고친 파일은 말없이 덮어쓰지 않는다. 문제가 있으면 아무것도 바꾸지 않는다.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : ''; };
const has = (name) => argv.includes(name);
const isOn = (v) => String(v).toLowerCase() === 'true';

const upstreamDir = path.resolve(opt('--upstream') || '');
const targetDir = path.resolve(opt('--target') || '');
const preview = has('--preview') || isOn(process.env.PREVIEW);
const overwrite = has('--overwrite') || isOn(process.env.OVERWRITE);
const push = has('--push');

const report = [];
const say = (line = '') => report.push(line);
function finish(code) {
  const text = report.join('\n') + '\n';
  process.stdout.write(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  process.exit(code);
}
function stop(message) { say(`## ❌ 업데이트하지 않았어요`); say(message); finish(1); }

function git(dir, args, { input, raw } = {}) {
  const out = execFileSync('git', ['-C', dir, '-c', 'core.quotepath=off', ...args], {
    input, maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  });
  return raw ? out : out.toString('utf8');
}

function listTree(dir, ref) {
  const map = new Map();
  for (const row of git(dir, ['ls-tree', '-r', '-z', '--full-tree', ref]).split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, type, sha] = row.slice(0, tab).split(' ');
    map.set(row.slice(tab + 1), { mode, type, sha });
  }
  return map;
}

function readPackage(dir, tree) {
  const entry = tree.get('package.json');
  if (!entry) return null;
  try { return JSON.parse(git(dir, ['cat-file', 'blob', entry.sha]).replace(/^﻿/, '')); }
  catch { return null; }
}

function compareVersion(a, b) {
  const parts = (v) => String(v || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

const matchRule = (file, rules) => rules.some((r) => (r.endsWith('/') ? file.startsWith(r) : file === r));

try {
  if (!opt('--upstream') || !opt('--target')) stop('--upstream 과 --target 경로가 필요해요.');

  const latest = listTree(upstreamDir, 'HEAD');
  const mine = listTree(targetDir, 'HEAD');
  const latestPkg = readPackage(upstreamDir, latest);
  const myPkg = readPackage(targetDir, mine);
  if (!latestPkg) stop('공식 저장소의 버전 정보를 읽지 못했어요. 문의처로 알려 주세요.');
  if (!myPkg) stop('내 저장소의 package.json 을 읽지 못했어요. 파일을 고쳤다면 되돌려 주세요.');
  if (myPkg.name !== latestPkg.name) stop(`다른 위젯의 저장소예요. (내 저장소: ${myPkg.name} / 업데이트: ${latestPkg.name})`);

  say(`내 버전 v${myPkg.version} → 최신 버전 v${latestPkg.version}`);
  if (compareVersion(myPkg.version, latestPkg.version) > 0) {
    say('내 버전이 더 높아서 아무것도 바꾸지 않았어요.');
    finish(0);
  }

  let rules = {};
  const rulesEntry = latest.get('updater/rules.json');
  if (rulesEntry) rules = JSON.parse(git(upstreamDir, ['cat-file', 'blob', rulesEntry.sha]));
  const keepMine = rules.keepMine || [];          // 내 파일 유지, 새 파일만 추가
  const skipIfChanged = rules.skipIfChanged || []; // 고쳤으면 건너뛰고 계속
  const never = ['.github/', ...(rules.never || [])];

  // 공식 저장소의 전체 이력: 파일마다 "한 번이라도 배포된 내용"과 내 버전 당시의 내용
  const history = new Map();
  const base = new Map();
  for (const commit of git(upstreamDir, ['rev-list', 'HEAD']).split('\n').filter(Boolean)) {
    const tree = listTree(upstreamDir, commit);
    const isBase = readPackage(upstreamDir, tree)?.version === myPkg.version;
    for (const [file, { sha }] of tree) {
      if (!history.has(file)) history.set(file, new Set());
      history.get(file).add(sha);
      if (isBase) {
        if (!base.has(file)) base.set(file, new Set());
        base.get(file).add(sha);
      }
    }
  }

  // 공식 파일 내용을 내 저장소로 가져온다 (비교·적용용)
  git(targetDir, ['fetch', '--quiet', '--no-tags', upstreamDir, 'HEAD']);

  const blob = (sha) => git(targetDir, ['cat-file', 'blob', sha], { raw: true });
  // 웹에서 복사·붙여넣기 하며 생기는 줄바꿈 차이는 "고친 것"으로 보지 않는다
  const normalize = (buf) => (buf.includes(0) ? null
    : buf.toString('utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\s+$/, ''));
  const sameText = (a, b) => {
    if (a === b) return true;
    const x = normalize(blob(a));
    return x !== null && x === normalize(blob(b));
  };

  const plan = { add: [], update: [], remove: [], conflict: [], keptEdit: [], skipped: [], keptRemoved: [] };
  const files = [...new Set([...latest.keys(), ...history.keys()])].sort();
  for (const file of files) {
    if (matchRule(file, never)) continue;
    const next = latest.get(file);
    const cur = mine.get(file);
    if (next && !['100644', '100755'].includes(next.mode)) continue;

    if (matchRule(file, keepMine)) {
      // 내가 지운 기본 파일은 되살리지 않는다
      if (next && !cur && !base.has(file)) plan.add.push({ file, ...next });
      continue;
    }
    if (next && !cur) { plan.add.push({ file, ...next }); continue; }
    if (!cur) continue;
    if (next && sameText(cur.sha, next.sha)) continue;

    const untouched = [...(history.get(file) || [])].some((sha) => sameText(cur.sha, sha));
    if (!next) {
      (untouched ? plan.remove : plan.keptRemoved).push({ file });
    } else if (untouched) {
      plan.update.push({ file, ...next });
    } else if (base.has(file) && [...base.get(file)].every((sha) => sha === next.sha)) {
      plan.keptEdit.push({ file }); // 공식 쪽은 안 바꾼 파일을 내가 고침 → 내 것 유지
    } else if (matchRule(file, skipIfChanged)) {
      plan.skipped.push({ file });
    } else {
      plan.conflict.push({ file, ...next });
    }
  }
  if (overwrite) plan.update.push(...plan.conflict.splice(0));

  const list = (title, items) => {
    if (!items.length) return;
    say(`\n### ${title} (${items.length}개)`);
    for (const { file } of items.slice(0, 40)) say(`- \`${file}\``);
    if (items.length > 40) say(`- 외 ${items.length - 40}개`);
  };

  if (plan.conflict.length) {
    list('내가 고친 파일이라 덮어쓸 수 없어요', plan.conflict);
    say('\n아무것도 바꾸지 않았어요. 고친 내용을 버려도 되면 "내가 고친 파일도 새 버전으로 덮어쓰기"를 켜고 다시 실행해 주세요.');
    say('고친 내용을 지켜야 하면 이 화면을 문의처로 보내 주세요.');
    stop('위 파일을 먼저 확인해 주세요.');
  }

  const changes = plan.add.length + plan.update.length + plan.remove.length;
  list('새 파일', plan.add);
  list('바뀌는 파일', plan.update);
  list('지워지는 파일', plan.remove);
  list('내가 고친 파일 (새 버전에서 안 바뀌어 그대로 둠)', plan.keptEdit);
  list('내가 고친 파일 (이번 업데이트에서 건너뜀)', plan.skipped);
  list('새 버전에서 빠졌지만 내가 고친 파일 (지우지 않음)', plan.keptRemoved);

  if (!changes) { say('\n## ✅ 이미 최신 상태예요'); finish(0); }
  if (preview) { say('\n## 👀 미리보기만 했어요 (바뀐 것 없음)'); finish(0); }

  const ZERO = '0'.repeat(40);
  const index = [
    ...[...plan.add, ...plan.update].map((e) => `${e.mode} ${e.sha}\t${e.file}\0`),
    ...plan.remove.map((e) => `0 ${ZERO}\t${e.file}\0`),
  ].join('');
  git(targetDir, ['update-index', '-z', '--index-info'], { input: index });

  const actor = process.env.GITHUB_ACTOR || 'widget-updater';
  const actorId = process.env.ACTOR_ID || '';
  const email = `${actorId ? actorId + '+' : ''}${actor}@users.noreply.github.com`;
  git(targetDir, ['-c', `user.name=${actor}`, '-c', `user.email=${email}`, 'commit', '--quiet',
    '-m', `위젯 업데이트 v${myPkg.version} → v${latestPkg.version}`]);

  if (push) {
    const branch = process.env.GITHUB_REF_NAME || git(targetDir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    try { git(targetDir, ['push', '--quiet', 'origin', `HEAD:${branch}`]); }
    catch (e) { stop(`저장소에 올리지 못했어요. 잠시 후 다시 실행해 주세요.\n\n\`\`\`\n${String(e.stderr || e.message).slice(0, 600)}\n\`\`\``); }
  }
  say(`\n## ✅ v${latestPkg.version} 로 업데이트했어요`);
  say('Vercel 이 자동으로 다시 배포해요. 1~3분 뒤 위젯을 새로고침해 확인해 주세요.');
  finish(0);
} catch (e) {
  stop(`예상하지 못한 오류예요. 아래 내용을 문의처로 보내 주세요.\n\n\`\`\`\n${String(e.stderr || e.message).slice(0, 600)}\n\`\`\``);
}

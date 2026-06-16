#!/usr/bin/env node
/*
 * fetch_law.js — 국가법령정보 Open API에서 현행 법령을 받아
 *                코퍼스 형식(.md, frontmatter + 조/항/호)으로 저장합니다.
 *
 * 사용법 (Node 18+ 필요, 내장 fetch 사용):
 *   node tools/fetch_law.js
 *
 * - 의존성 없음. 브라우저 불필요.
 * - 아래 LAWS 배열에 법령명을 넣으면 lawSearch로 현행 MST를 자동 조회 후 본문을 받습니다.
 * - 결과는 코퍼스 폴더(이 스크립트의 상위 폴더) 아래 지정 경로에 저장됩니다.
 * - 부칙은 기본적으로 '현행 최신본'만 수록합니다(TRIM_BUCHIK=true). 전체 이력이 필요하면 false.
 *
 * 한글이 깨질 경우: API는 UTF-8을 반환합니다. 콘솔 인코딩 문제면 파일은 정상입니다.
 */

'use strict';
const fs = require('fs');
const path = require('path');

// ───────── 설정 ─────────
// OC(Open API 사용자 키)는 코드에 박지 않습니다. 다음 우선순위로 읽습니다:
//   1) 환경변수 LAW_OC
//   2) tools/config.local.js 의 { OC: '...' }   (git에서 제외됨)
// 키가 없으면 안내 후 종료합니다.
function loadOC() {
  if (process.env.LAW_OC && process.env.LAW_OC.trim()) return process.env.LAW_OC.trim();
  try {
    const cfg = require('./config.local.js');
    if (cfg && cfg.OC && String(cfg.OC).trim()) return String(cfg.OC).trim();
  } catch (e) { /* 파일 없음 → 아래 안내 */ }
  console.error(
    'OC 키가 설정되지 않았습니다. 둘 중 하나로 설정하세요:\n' +
    '  • 환경변수:  set LAW_OC=발급받은키   (Windows) / export LAW_OC=...  (mac/Linux)\n' +
    '  • 설정파일:  tools/config.example.js 를 복사해 tools/config.local.js 를 만들고 OC 값 입력\n' +
    '  키 발급: open.law.go.kr → OPEN API 신청');
  process.exit(1);
}
const OC = loadOC();
const EFYD = '';                     // 특정 시행일(YYYYMMDD) 강제 시 입력, 비우면 현행
const TRIM_BUCHIK = true;            // true=최신 부칙만, false=부칙 전체
const CORPUS_ROOT = path.resolve(__dirname, '..');  // tools/ 의 상위 = 코퍼스 루트

// 받을 법령 목록: out은 CORPUS_ROOT 기준 상대경로
//  - mst를 지정하면 그 일련번호로 바로 본문을 받습니다(가장 확실).
//  - mst를 비우면 법령명으로 현행 MST를 자동 검색합니다.
//  - 법이 개정되면 MST가 바뀌므로, 최신본을 원하면 mst를 지우고 검색에 맡기거나 새 MST로 갱신하세요.
const LAWS = [
  { name: '건축법',        out: 'laws/건축법/법.md',     mst: '273437' }, // 제21035호, 시행 2026-02-27
  { name: '건축법 시행령', out: 'laws/건축법/시행령.md', mst: '273503' }, // 제35717호, 시행 2026-02-27
  { name: '건축법 시행규칙', out: 'laws/건축법/시행규칙.md', mst: '283727' }, // 제1567호, 시행 2026-02-27
];

// ───────── 초경량 XML 파서 (CDATA·주석 지원) ─────────
function parseXML(s) {
  let i = 0;
  function nodes() {
    const out = [];
    while (i < s.length) {
      if (s.startsWith('<!--', i)) { i = s.indexOf('-->', i) + 3; continue; }
      if (s.startsWith('<![CDATA[', i)) { const e = s.indexOf(']]>', i); out.push({ text: s.slice(i + 9, e) }); i = e + 3; continue; }
      if (s.startsWith('<?', i)) { i = s.indexOf('?>', i) + 2; continue; }
      if (s.startsWith('</', i)) { return out; }
      if (s[i] === '<') {
        const e = s.indexOf('>', i);
        let raw = s.slice(i + 1, e);
        const self = raw.endsWith('/');
        const tag = raw.replace(/\/$/, '').trim().split(/\s/)[0];
        i = e + 1;
        if (self) { out.push({ tag, children: [] }); continue; }
        const kids = nodes();
        const close = s.indexOf('>', i); i = close + 1;  // consume </tag>
        out.push({ tag, children: kids });
        continue;
      }
      const nt = s.indexOf('<', i);
      const t = s.slice(i, nt < 0 ? s.length : nt);
      if (t.length) out.push({ text: t });
      i = nt < 0 ? s.length : nt;
    }
    return out;
  }
  return { tag: '#root', children: nodes() };
}
function unescapeXML(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
          .replace(/&amp;/g, '&');
}
function textOf(node) {
  if (!node) return '';
  if (node.text != null) return node.text;
  return (node.children || []).map(textOf).join('');
}
function child(node, tag) { return (node.children || []).find(c => c.tag === tag); }
function kids(node, tag) { return (node.children || []).filter(c => c.tag === tag); }
function getAll(node, tag, acc = []) {
  for (const c of node.children || []) {
    if (c.tag === tag) acc.push(c);
    if (c.children) getAll(c, tag, acc);
  }
  return acc;
}
function val(node, tag) { const c = child(node, tag); return c ? unescapeXML(textOf(c)) : ''; }

// ───────── 텍스트 정리 ─────────
function clean(s) {
  return (s || '').replace(/\r/g, '').replace(/\t+/g, ' ')
    .replace(/[ ]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ───────── 위계 추론 ─────────
function hierarchyOf(jong) {
  if (/법률/.test(jong)) return '법';
  if (/대통령령/.test(jong)) return '시행령';
  if (/부령/.test(jong)) return '시행규칙';
  if (/고시|훈령|예규/.test(jong)) return '행정규칙';
  return jong || '법';
}

// ───────── XML → Markdown 변환 ─────────
function convert(xml, mst) {
  const root = parseXML(xml);
  const basic = getAll(root, '기본정보')[0];
  const bg = t => clean(val(basic, t));
  const jong = bg('법종구분');
  const fm =
`---
법령명: ${bg('법령명_한글')}
위계: ${hierarchyOf(jong)}
법종구분: ${jong}
법령ID: "${bg('법령ID')}"
공포번호: ${bg('공포번호')}
공포일: ${bg('공포일자')}
시행일: ${bg('시행일자')}
제개정구분: ${bg('제개정구분')}
소관부처: ${bg('소관부처')}
출처: 국가법령정보센터 Open API
법령일련번호_MST: "${mst}"
원본형식: XML(API)
상태: 검증완료
최종정제일: ${new Date().toISOString().slice(0, 10)}
비고: 별표·서식은 별도 API(본문 HTML)로 추후 추가${TRIM_BUCHIK ? ' / 부칙은 현행 최신본만 수록' : ''}
---

`;
  let out = '# ' + bg('법령명_한글') + '\n';
  for (const j of getAll(root, '조문단위')) {
    const yn = clean(val(j, '조문여부'));
    const content = clean(val(j, '조문내용'));
    if (yn === '전문') { out += '\n## ' + content + '\n'; continue; }
    const num = clean(val(j, '조문번호'));
    const branch = clean(val(j, '조문가지번호'));
    const title = clean(val(j, '조문제목'));
    out += '\n### 제' + num + '조' + (branch ? '의' + branch : '') + (title ? '(' + title + ')' : '') + '\n';
    const hangs = kids(j, '항');
    const directHo = kids(j, '호');
    if (hangs.length === 0 && directHo.length === 0) {
      out += '\n' + content.replace(/^제\s*\S*?조(의\d+)?\s*(\([^)]*\))?\s*/, '').trim() + '\n';
    } else {
      for (const h of hangs) {
        out += '\n' + clean(val(h, '항내용')) + '\n';
        for (const ho of kids(h, '호')) {
          out += clean(val(ho, '호내용')) + '\n';
          for (const m of kids(ho, '목')) out += '  ' + clean(val(m, '목내용')) + '\n';
        }
      }
      for (const ho of directHo) {
        out += '\n' + clean(val(ho, '호내용')) + '\n';
        for (const m of kids(ho, '목')) out += '  ' + clean(val(m, '목내용')) + '\n';
      }
    }
  }
  const buchik = getAll(root, '부칙단위');
  if (buchik.length) {
    out += '\n\n---\n\n## 부칙\n';
    const list = TRIM_BUCHIK ? buchik.slice(-1) : buchik;
    if (TRIM_BUCHIK) out += '\n> 현행 시행본 기준 최신 부칙만 수록. 전체 개정 부칙은 frontmatter의 법령일련번호(MST)로 재취득 가능.\n';
    for (const b of list) out += '\n' + clean(val(b, '부칙내용') || textOf(b)) + '\n';
  }
  return fm + out;
}

// ───────── API 호출 ─────────
const API = 'https://www.law.go.kr/DRF';
async function getText(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
  return await r.text();
}
async function findMST(name) {
  // 검색은 구조가 안정적인 HTML 출력을 사용: 각 법령명이 <a ...MST=숫자...>법령명</a> 링크로 나옴
  const url = `${API}/lawSearch.do?OC=${OC}&target=law&type=HTML&display=100&query=${encodeURIComponent(name)}`;
  const html = await getText(url);
  const re = /<a[^>]*?MST=(\d+)[^>]*?>([\s\S]*?)<\/a>/g;
  const found = [];
  let m;
  while ((m = re.exec(html))) {
    const mst = m[1];
    const text = unescapeXML(m[2].replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    if (text) found.push({ mst, text });
  }
  const exact = found.find(f => f.text === name.trim());
  if (exact) return exact.mst;
  throw new Error(`'${name}' 의 현행 MST를 찾지 못했습니다. 후보: ${found.slice(0, 12).map(f => f.text + '(' + f.mst + ')').join(', ') || '(없음)'}`);
}

// ───────── 메인 ─────────
async function main() {
  const v = process.versions.node.split('.').map(Number);
  if (v[0] < 18) { console.error('Node 18+ 가 필요합니다(내장 fetch). 현재:', process.version); process.exit(1); }
  for (const law of LAWS) {
    try {
      process.stdout.write(`[${law.name}] `);
      let mst = law.mst;
      if (mst) { process.stdout.write(`MST=${mst}(지정), `); }
      else { process.stdout.write('MST 검색… '); mst = await findMST(law.name); process.stdout.write(`${mst}, `); }
      process.stdout.write('본문 수신… ');
      const efy = EFYD ? `&efYd=${EFYD}` : '';
      const xml = await getText(`${API}/lawService.do?OC=${OC}&target=law&MST=${mst}&type=XML${efy}`);
      const md = convert(xml, mst);
      const dest = path.join(CORPUS_ROOT, law.out);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, md, 'utf8');
      const jo = (md.match(/^### 제/gm) || []).length;
      console.log(`저장 완료 → ${law.out} (${(md.length / 1024).toFixed(0)}KB, 조문 ${jo}개)`);
    } catch (e) {
      console.log('실패:', e.message);
    }
  }
  console.log('\n완료. index.yaml 등록은 코퍼스 안내를 참고하세요.');
}

module.exports = { parseXML, convert, getAll, val, clean, findMST };
if (require.main === module) main();

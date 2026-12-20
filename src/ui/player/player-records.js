import { SYMBOL_NAMES } from '../../game/symbols.js';
import { node } from '../shared/dom.js';
import { changeLabel } from './player-copy.js';

const fmt = n => Math.round(n).toLocaleString('en-US');
const date = time => new Date(time).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

export function emptyRecords(message, detail) {
  const body = node('div', 'records-empty');
  body.append(node('strong', '', message), node('p', '', detail));
  return body;
}

export function placeResetMarker(body,history,reset) {
  body.querySelector('.balance-reset-record')?.remove();
  if(!reset)return;
  const cards=[...body.querySelectorAll('.play-record')],anchor=reset.roundId&&history.some(r=>r.id===reset.roundId);
  const index=history.findIndex(round=>anchor?round.id===reset.roundId:Date.parse(round.time)<=Date.parse(reset.time));
  const summary=index<0&&history.length>0,card=node('article','balance-reset-record'),title=node('div','reset-record-title');
  title.append(node('time','',date(reset.time)),node('strong','',summary?'最近一次餘額重設':'餘額重設'));
  card.append(title,node('strong','reset-record-balance',`重設後餘額 ${fmt(reset.balance)}`),node('p','',summary?'此為最近一次重設摘要；週簽到進度與遊玩歷史保留':'週簽到進度與遊玩歷史保留'));
  // Pin older resets above the page until their round loads.
  body.insertBefore(card,cards[index<0?0:index]||null);
}

export function roundRecords(history,{balanceReset}={}) {
  if (!history.length&&!balanceReset) return emptyRecords('第一場表演，等你開場', '按下 SPIN，這裡就會留下每一局的獎勵與戲籌變化。');
  const body = node('div', 'player-records');
  body.append(node('p', 'records-caption', '最近 100 局 · 點開一局查看得獎組合'));
  for (const round of history) {
    const card = node('details', 'play-record');
    const summary = node('summary', 'record-summary');
    const title = node('div', 'record-title');
    title.append(node('time', '', date(round.time)), node('strong', '', round.payout ? `獲得 ${fmt(round.payout)} 戲籌` : '這局沒有得獎'));
    const change = node('div', `record-change ${round.net > 0 ? 'is-positive' : ''}`);
    change.append(node('span', '', '戲籌變化'), node('strong', '', `${round.net > 0 ? '+' : ''}${fmt(round.net)}`));
    summary.append(title, change, node('span', 'record-chevron', ''));
    const detail = node('div', 'record-detail');
    detail.append(node('p', 'record-balance', `下注 ${fmt(round.bet)} · 結束餘額 ${fmt(round.after)}`));
    if (round.wins?.length) {
      const list = node('ul', 'record-wins');
      for (const win of round.wins) {
        const item = node('li', '');
        item.append(node('span', '', `${SYMBOL_NAMES[win.symbol] || '中獎圖標'} ${win.count} 連${win.ways ? ` · ${win.ways} 組` : ''}`), node('b', '', `+${fmt(win.payout)}`));
        list.append(item);
      }
      detail.append(list);
    } else detail.append(node('p', '', '這局沒有連出中獎組合。'));
    detail.append(node('p', 'record-outcome', round.net === 0 ? '這局的戲籌沒有變化。' : `這局${changeLabel(round.net)}戲籌。`));
    card.append(summary, detail);
    body.append(card);
  }
  placeResetMarker(body,history,balanceReset);
  return body;
}

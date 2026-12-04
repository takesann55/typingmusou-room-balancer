// ==UserScript==
// @name         タイピング無双 フレンド対戦の戦力調整
// @namespace    https://github.com/takesann55/typingmusou-room-balancer
// @version      1.0.0
// @description  直近の平均打鍵速度から、対戦席の入れ替えまたはチーム別HP倍率を計算します。
// @match        https://typingmusou.com/*
// @run-at       document-idle
// @grant        none
// @sandbox      raw
// @noframes
// @updateURL    https://raw.githubusercontent.com/takesann55/typingmusou-room-balancer/main/room-balancer.user.js
// @downloadURL  https://raw.githubusercontent.com/takesann55/typingmusou-room-balancer/main/room-balancer.user.js
// ==/UserScript==

(() => {
  'use strict';
  const panelId = 'tm-room-balancer';
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const idsOf = seats => seats.map(s => s.occupant.userId);
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const readHp = rules => [rules?.hpMul?.team1 ?? 1, rules?.hpMul?.team2 ?? 1];
  const fmt = n => Number(n.toFixed(1)).toLocaleString('ja-JP');
  const roomPath = () => /^\/(?:[^/]+\/)?battle\/room\/[^/]+\/?$/.test(location.pathname);
  function requireThat(test, message) {
    if (!test) throw new Error(message);
  }

  // The game's seats and rule callbacks are React props. Use the committed tree:
  // host DOM pointers can refer to the previous alternate after a room update.
  function findFiber(root, predicate) {
    const stack = [root];
    while (stack.length) {
      const fiber = stack.pop();
      if (predicate(fiber)) return fiber;
      for (let child = fiber.child; child; child = child.sibling) stack.push(child);
    }
    return null;
  }

  function readRoom(dialog) {
    requireThat(dialog.isConnected && roomPath(), '設定画面を開き直してください。');
    const key = Object.keys(dialog).find(k => k.startsWith('__reactFiber$'));
    let fiber = dialog[key];
    while (fiber?.return) fiber = fiber.return;
    const root = fiber?.stateNode?.current;
    requireThat(root, 'ゲーム画面との接続を確認できません。');
    let rules = findFiber(root, f => f.stateNode === dialog);
    while (rules && typeof rules.memoizedProps?.onDraftChange !== 'function') rules = rules.return;
    const props = rules?.memoizedProps;
    requireThat(props && ['1v1', '2v2'].includes(props.format), 'ルール画面の仕様を確認できません。');
    requireThat(props.isHost && !props.locked, '待機中のルームホストが操作できます。');
    const seating = findFiber(root, f => {
      const p = f.memoizedProps;
      return p?.format === props.format && Array.isArray(p.seats) && typeof p.onMove === 'function';
    })?.memoizedProps;
    requireThat(seating?.canManage && seating.myUserId, 'ホストの座席情報を取得できません。');
    const section = hpSection(dialog);
    const sliders = [...(section?.querySelectorAll('input[type="range"]') ?? [])];
    const apply = findFiber(rules, f => typeof f.memoizedProps?.onApply === 'function' &&
      Object.hasOwn(f.memoizedProps, 'info') && !f.memoizedProps.disabled)?.memoizedProps.onApply;
    requireThat(sliders.length === 2 && sliders.every(s => !s.disabled) && apply,
      'HP倍率の操作欄を確認できません。');
    const hp = sliders.map(s => Number(s.value));
    const seats = [...seating.seats].filter(s => !s.disabled && s.occupant)
      .sort((a,b) => a.team - b.team || a.slotIndex - b.slotIndex);
    requireThat(seats.every(s => [1,2].includes(s.team) && [0,1].includes(s.slotIndex) && s.occupant.userId) &&
      seats.length <= 4 && new Set(idsOf(seats)).size === seats.length &&
      seats.some(s => s.team === 1) && seats.some(s => s.team === 2), '両チームに対戦者がそろってから計算してください。');
    const layout = seating.seats.map(s => [s.team,s.slotIndex,!!s.disabled]).sort();
    const signature = JSON.stringify([location.pathname, props.format, seating.myUserId, layout,
      seats.map(s => [s.team,s.slotIndex]), props.rules, hp]);
    return {root, seats, seating, rules:props.rules, format:props.format, hp, sliders, apply, signature};
  }

  function hpSection(dialog) {
    return dialog.querySelector('img[src*="/room-rules/hp-balance"]')?.closest('section') ?? null;
  }

  async function recent(room) {
    const players = new Map();
    const others = room.seats.filter(s => s.occupant.userId !== room.seating.myUserId);
    await Promise.all(others.map(async ({occupant}) => {
      const response = await fetch('/api/battle/handicap?opponentId=' + encodeURIComponent(occupant.userId),
        {credentials:'same-origin', cache:'no-store', signal:AbortSignal.timeout(10000)});
      requireThat(response.ok, '速度記録を取得できません（HTTP ' + response.status + '）。');
      const data = await response.json();
      players.set(occupant.userId, data.opponent);
      if (data.me) players.set(room.seating.myUserId, data.me);
    }));
    const missing = room.seats.filter(({occupant}) => {
      const p = players.get(occupant.userId);
      return !Number.isFinite(p?.wpm) || p.wpm <= 0 || !Number.isInteger(p.games) || p.games < 1;
    });
    requireThat(!missing.length, '直近の有効な速度を取得できません：' +
      missing.map(s => s.occupant.username).join('、'));
    return players;
  }

  function strength(seats, ids, players, hp) {
    const total = [0,0];
    seats.forEach((seat,i) => { total[seat.team-1] += players.get(ids[i]).wpm; });
    return total.map((value,i) => value * hp[i]);
  }

  // A relative gap avoids preferring a pair of smaller HP multipliers solely
  // because both sides' absolute numbers became smaller.
  function gap([a,b]) { return Math.abs(a-b) / Math.max(a,b); }

  function better(rank, best) {
    for (let i = 0; i < rank.length; i++) {
      if (Math.abs(rank[i]-best[i]) > 1e-10) return rank[i] < best[i];
    }
    return false;
  }

  function permutations(values) {
    if (!values.length) return [[]];
    return values.flatMap((v,i) => permutations(values.filter((_,j) => i !== j)).map(rest => [v,...rest]));
  }

  function solve(room, players, mode) {
    const ids = idsOf(room.seats);
    let chosen, best;
    function consider(order, hp, tie) {
      const power = strength(room.seats, order, players, hp);
      const rank = [gap(power), ...tie];
      if (!best || better(rank, best)) {
        best = rank;
        chosen = {order, hp, power};
      }
    }
    if (mode === 'seats') {
      for (const order of permutations(ids)) {
        const changed = order.filter((id,i) => id !== ids[i]).length;
        const roleChanges = order.filter((id,i) => room.seats[ids.indexOf(id)].slotIndex !== room.seats[i].slotIndex).length;
        consider(order, room.hp, [changed, roleChanges]);
      }
    } else {
      const choices = room.sliders.map(s => {
        const low = +s.min, high = +s.max, step = +s.step;
        const count = Math.round((high-low)/step);
        requireThat(low > 0 && step > 0 && count >= 0 && count <= 100, 'HP倍率の範囲が未対応です。');
        return Array.from({length:count+1}, (_,i) => +(low+i*step).toFixed(4));
      });
      for (const a of choices[0]) for (const b of choices[1]) {
        // On a tie change fewer controls, then prefer multipliers nearer their current values.
        consider(ids, [a,b], [Number(a !== room.hp[0]) + Number(b !== room.hp[1]),
          Math.abs(a-room.hp[0])+Math.abs(b-room.hp[1]), Math.abs(a-1)+Math.abs(b-1)]);
      }
    }
    return chosen;
  }

  function element(tag, text) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function button(label, action) {
    const el = element('button', label);
    el.type = 'button';
    el.style.cssText = 'padding:.35rem .65rem;border:1px solid currentColor;border-radius:.25rem;text-align:left;cursor:pointer';
    el.addEventListener('click', action);
    return el;
  }

  function assertCurrent(dialog, initial, ids) {
    const live = readRoom(dialog);
    requireThat(live.signature === initial.signature && equal(idsOf(live.seats), ids),
      '座席またはルールが変わりました。現在の状態から再計算してください。');
    return live;
  }

  async function until(check, timeout = 5500) {
    const end = performance.now() + timeout;
    do {
      const value = check();
      if (value) return value;
      await pause(80);
    } while (performance.now() < end);
    throw new Error('ルームから反映を確認できませんでした。現在の設定を確認して再計算してください。');
  }

  // 2v2 uses the game's seat-card buttons. These take the same path as the
  // host selecting one occupied card and clicking another occupied card.
  function cardButton(room, seat) {
    const key = 't' + seat.team + 's' + seat.slotIndex;
    const card = findFiber(room.root, f => f.key === key && f.type === 'div')?.stateNode;
    const b = card?.querySelector('button.absolute[aria-label]');
    requireThat(b && !b.disabled, '対戦席の交換ボタンを確認できません。');
    return b;
  }

  async function exchange(dialog, initial, order) {
    let ids = idsOf(initial.seats);
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] === order[i]) continue;
      const j = ids.indexOf(order[i]);
      const live = assertCurrent(dialog, initial, ids);
      if (live.format === '2v2') {
        requireThat(!live.seating.pendingMove, '選択中の座席を解除してから再計算してください。');
        cardButton(live, live.seats[j]).click();
        const selected = await until(() => {
          const current = assertCurrent(dialog, initial, ids);
          const pending = current.seating.pendingMove;
          if (!pending) return null;
          requireThat(pending.from === 'seat' && pending.userId === ids[j], '座席選択が変更されました。');
          return current;
        });
        cardButton(selected, selected.seats[i]).click();
      } else {
        live.seating.onMove(ids[j], {kind:'seat', team:live.seats[i].team, slotIndex:live.seats[i].slotIndex});
      }
      const expected = [...ids];
      [expected[i], expected[j]] = [expected[j], expected[i]];
      await until(() => {
        const current = readRoom(dialog);
        const actual = idsOf(current.seats);
        requireThat(current.signature === initial.signature && (equal(actual,ids) || equal(actual,expected)),
          '交換中に座席またはルールが変わりました。再計算してください。');
        return equal(actual,expected);
      });
      ids = expected;
    }
  }

  function mount(dialog, section) {
    const box = element('section');
    box.id = panelId;
    box.style.cssText = 'margin-top:.75rem;padding:.75rem;border-top:1px solid #7777;font-size:12px;line-height:1.6';
    const controls = element('div');
    controls.style.cssText = 'display:flex;gap:.5rem;flex-wrap:wrap;margin:.4rem 0';
    const info = element('div');
    info.style.whiteSpace = 'pre-line';
    info.setAttribute('aria-live','polite');
    const message = text => info.replaceChildren(element('p',text));
    box.append(element('strong','直近の打鍵速度で戦力を調整'),controls,info);
    section.append(box);
    let busy = false;
    function setBusy(value) {
      busy = value;
      for (const b of controls.children) b.disabled = value;
    }

    async function preview(mode) {
      if (busy) return;
      setBusy(true);
      message('対戦席のプレイヤーの直近速度を取得中…');
      try {
        const room = readRoom(dialog);
        requireThat(equal(readHp(room.rules), room.hp), '手動で変更したHP倍率の反映後に計算してください。');
        const players = await recent(room);
        const ids = idsOf(room.seats);
        assertCurrent(dialog, room, ids);
        const plan = solve(room, players, mode);
        const before = strength(room.seats, ids, players, room.hp);
        const lines = ['推定戦力 ＝ 各チームの直近平均速度の合計 × HP倍率'];
        for (const team of [1,2]) {
          const seats = room.seats.map((s,i) => ({s,id:plan.order[i]})).filter(x => x.s.team === team);
          const names = seats.map(({s,id}) => {
            const who = room.seats[ids.indexOf(id)].occupant;
            const tag = room.format === '2v2' ? (s.slotIndex === 0 ? '先発 ' : '控え ') : '';
            const p = players.get(id);
            return tag + who.username + '（' + fmt(p.wpm) + '字/分・' + p.games + '戦）';
          });
          const t = team-1;
          lines.push('チーム' + team + '　' + names.join('、') +
            '\n　HP ×' + room.hp[t].toFixed(1) + ' → ×' + plan.hp[t].toFixed(1) +
            '　推定戦力 ' + fmt(before[t]) + ' → ' + fmt(plan.power[t]));
        }
        if (ids.some(id => players.get(id).games < 3)) lines.push('3戦未満のプレイヤーを含むため、速度は暫定値です。');
        lines.push('推定戦力差　' + fmt(100*gap(before)) + '% → ' + fmt(100*gap(plan.power)) + '%');
        const changed = !equal(ids,plan.order) || !equal(room.hp,plan.hp);
        if (!changed) lines.push('現在の設定が最も均等です。');
        message(lines.join('\n'));
        if (changed) info.append(button(mode === 'seats' ? 'この編成に入れ替える' : 'このHP倍率を適用', async event => {
          if (busy) return;
          event.currentTarget.disabled = true;
          setBusy(true);
          try {
            const current = assertCurrent(dialog,room,ids);
            if (mode === 'seats') {
              await exchange(dialog,room,plan.order);
            } else {
              current.apply({team1:plan.hp[0],team2:plan.hp[1]});
              await until(() => {
                const state = readRoom(dialog);
                requireThat(equal(idsOf(state.seats),ids), '参加者が変わりました。現在の状態から再計算してください。');
                return equal(readHp(state.rules),plan.hp) && equal(state.hp,plan.hp);
              });
            }
            message(lines.join('\n') + '\nルームに反映しました。');
          } catch (error) { message(error.message); }
          finally { setBusy(false); }
        }));
      } catch (error) {
        message(error.name === 'TimeoutError' ? '速度記録の取得がタイムアウトしました。再計算してください。' : error.message);
      } finally { setBusy(false); }
    }
    controls.append(button('ハンデ固定・チームを組み替える', () => preview('seats')),
      button('メンバー固定・HP倍率を調整', () => preview('hp')));
  }

  // Next.js can navigate into the room without reloading the tab.
  let scheduled = false;
  function scan() {
    scheduled = false;
    if (!roomPath()) return;
    for (const dialog of document.querySelectorAll('[role="dialog"][aria-modal="true"]')) {
      const section = hpSection(dialog);
      if (section && !section.querySelector('#' + panelId)) mount(dialog,section);
    }
  }
  new MutationObserver(() => {
    if (!scheduled && roomPath()) { scheduled = true; requestAnimationFrame(scan); }
  }).observe(document.documentElement,{childList:true,subtree:true});
  scan();
})();

// ==UserScript==
// @name         タイピング無双 フレンド対戦の戦力調整
// @namespace    https://github.com/takesann55/typingmusou-room-balancer
// @version      1.2.0
// @description  打鍵速度、装備キャラ、凸数、ルームルールから編成とHP倍率を比較します。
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
    requireThat(!props.locked, 'ルームが待機中のときに計算できます。');
    const seating = findFiber(root, f => {
      const p = f.memoizedProps;
      return p?.format === props.format && Array.isArray(p.seats) && typeof p.onMove === 'function';
    })?.memoizedProps;
    requireThat(seating?.myUserId, 'ルームの座席情報を取得できません。');
    const canApply = !!(props.isHost && seating.canManage);
    const section = hpSection(dialog);
    const sliders = [...(section?.querySelectorAll('input[type="range"]') ?? [])];
    const apply = findFiber(rules, f => typeof f.memoizedProps?.onApply === 'function' &&
      Object.hasOwn(f.memoizedProps, 'info') && !f.memoizedProps.disabled)?.memoizedProps.onApply;
    requireThat(sliders.length === 2 && (!canApply || (sliders.every(s => !s.disabled) && apply)),
      'HP倍率の操作欄を確認できません。');
    const hp = sliders.map(s => Number(s.value));
    const seats = [...seating.seats].filter(s => !s.disabled && s.occupant)
      .sort((a,b) => a.team - b.team || a.slotIndex - b.slotIndex);
    requireThat(seats.every(s => [1,2].includes(s.team) && [0,1].includes(s.slotIndex) && s.occupant.userId) &&
      seats.length <= 4 && new Set(idsOf(seats)).size === seats.length &&
      seats.some(s => s.team === 1) && seats.some(s => s.team === 2), '両チームに対戦者がそろってから計算してください。');
    const layout = seating.seats.map(s => [s.team,s.slotIndex,!!s.disabled]).sort();
    const signature = JSON.stringify([location.pathname, props.format, seating.myUserId, canApply, layout,
      seats.map(s => [s.team,s.slotIndex]), props.rules, hp]);
    return {root, seats, seating, canApply, rules:props.rules, format:props.format, hp, sliders, apply, signature};
  }

  function hpSection(dialog) {
    return dialog.querySelector('img[src*="/room-rules/hp-balance"]')?.closest('section') ?? null;
  }

  const characterNames = new Map(Object.entries({
    samurai:'侍', ninja:'忍者', busou:'武僧', yamabushi:'山伏', miko:'巫女', onmyoji:'陰陽師',
    hannya:'般若', oni:'鬼', tengu:'天狗', raijin:'雷神', fujin:'風神', shogun:'将軍', kyuubi:'九尾', seiryu:'青龍'
  }));

  // Character and skill data from the room build (chunk 65194, Dec 6 2026).
  // Combat references: modules 58619 (typed damage), 31961 (enhancements),
  // 79198 (effects) and 78312 (room rules). Only the estimator runs here.
  const fighters = {
    samurai: {hp:10000, atk:1.06, def:1,
      mid:{"cost":50,"effects":[{"type":"damage","value":1170}]},
      ult:{"cost":100,"effects":[{"type":"damage","value":2450}]}},
    ninja: {hp:10000, atk:1.07, def:0.9,
      mid:{"cost":40,"effects":[{"type":"damage","value":1020},{"type":"stun","value":0.8,"duration":0.8}]},
      ult:{"cost":100,"effects":[{"type":"stun","value":2,"duration":2},{"type":"damage","value":2800}]}},
    busou: {hp:11200, atk:0.87, def:1.1,
      mid:{"cost":60,"effects":[{"type":"barrier","value":1610,"duration":27}]},
      ult:{"cost":100,"effects":[{"type":"barrier","value":2300,"duration":29}]}},
    yamabushi: {hp:10800, atk:1, def:1.05,
      mid:{"cost":40,"effects":[{"type":"dot","value":100,"duration":8}]},
      ult:{"cost":100,"effects":[{"type":"dot","value":190,"duration":12},{"type":"atkDebuff","value":0.2,"duration":12}]}},
    miko: {hp:10800, atk:0.9, def:1.14,
      mid:{"cost":50,"effects":[{"type":"heal","value":1100}]},
      ult:{"cost":100,"effects":[{"type":"heal","value":2300},{"type":"spRefill","value":25},{"type":"dmgReduction","value":0.12,"duration":8}]}},
    onmyoji: {hp:9600, atk:1.17, def:0.95,
      mid:{"cost":50,"effects":[{"type":"damage","value":1050},{"type":"comboReset","value":0},{"type":"spDrain","value":5}]},
      ult:{"cost":100,"effects":[{"type":"damage","value":2350},{"type":"spDrain","value":25},{"type":"comboLock","value":0,"duration":10}]}},
    hannya: {hp:10300, atk:0.9, def:1.05,
      mid:{"cost":45,"effects":[{"type":"damage","value":1010},{"type":"atkDebuff","value":0.18,"duration":12}]},
      ult:{"cost":100,"effects":[{"type":"damage","value":1500},{"type":"atkDebuff","value":0.35,"duration":14},{"type":"dot","value":130,"duration":12}]}},
    oni: {hp:9500, atk:1.34, def:0.85,
      mid:{"cost":45,"effects":[{"type":"damage","value":650},{"type":"lifesteal","value":0.52}]},
      ult:{"cost":100,"effects":[{"type":"damage","value":2000},{"type":"lifesteal","value":1},{"type":"spDrain","value":15}]}},
    tengu: {hp:9500, atk:1.16, def:0.9,
      mid:{"cost":35,"effects":[{"type":"damage","value":850},{"type":"atkBuff","value":0.26,"duration":9}]},
      ult:{"cost":100,"effects":[{"type":"damage","value":2450},{"type":"atkBuff","value":0.45,"duration":10}]}},
    raijin: {hp:9950, atk:1.19, def:0.95,
      mid:{"cost":35,"effects":[{"type":"damage","value":580},{"type":"spRefill","value":10}]},
      ult:{"cost":100,"effects":[{"type":"damage","value":1950},{"type":"spRefill","value":25}]}},
    fujin: {hp:10000, atk:1.11, def:0.9,
      mid:{"cost":35,"effects":[{"type":"damage","value":620},{"type":"spDrain","value":12},{"type":"atkBuff","value":0.25,"duration":9}]},
      ult:{"cost":100,"effects":[{"type":"damage","value":1820},{"type":"comboReset","value":0},{"type":"atkBuff","value":0.35,"duration":10}]}},
    shogun: {hp:10380, atk:0.9, def:1.1,
      mid:{"cost":65,"effects":[{"type":"damage","value":1580},{"type":"reflect","value":0.11,"duration":12}]},
      ult:{"cost":100,"effects":[{"type":"damage","value":1500},{"type":"heal","value":550},{"type":"reflect","value":0.12,"duration":12}]}},
    kyuubi: {hp:9500, atk:1.09, def:1.05,
      mid:{"cost":55,"effects":[{"type":"damage","value":830},{"type":"dot","value":80,"duration":6}]},
      ult:{"cost":100,"effects":[{"type":"damage","value":1320},{"type":"dot","value":88,"duration":8},{"type":"heal","value":450}]}},
    seiryu: {hp:10000, atk:1.01, def:1,
      mid:{"cost":40,"effects":[{"type":"comboBoost","value":5},{"type":"damage","value":1000},{"type":"comboGuard","value":0,"duration":6}]},
      ult:{"cost":100,"effects":[{"type":"comboBoost","value":10},{"type":"damage","value":1500,"comboScale":true},{"type":"comboGuard","value":0,"duration":12}]}}
  };

  // Reference exchange, not a prediction of the server's RNG. One representative
  // medium word costs 10 correct keys. The game measures five keys per WPM.
  const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
  const healthAttack = [1, 1.0247, 1.0247, 1.05, 1.05, 1.05];
  const defenseSkill = [1, 1, 1.0247, 1.0247, 1.05, 1.05];
  function typingRates(wpm, accuracy, strongPenalty) {
    const words = wpm / 120;
    // Negative binomial: failures before 10 correct keys. The fifth miss
    // cuts the word. The profile supplies average accuracy, not a miss log.
    const clean = accuracy ** 10;
    let prob = clean, credit = 0, completed = 0;
    for (let misses = 0; misses < 5; misses++) {
      const factor = misses < 3 ? 1 : (strongPenalty ? [0.5, 0.25] : [0.8, 0.7])[misses-3];
      credit += prob * factor;
      completed += prob;
      prob *= (10 + misses) / (misses + 1) * (1 - accuracy);
    }
    return {base:300 * words * credit * clamp(wpm / 60, 0.5, 3),
      sp:5 * words * credit, words, clean, completed};
  }

  function starFor(player, id, rule) {
    if (rule === 'zero') return 0;
    if (rule === 'max') return 5;
    return clamp(Math.floor(Number(player.enhancements[id]?.star) || 0), 0, 5);
  }

  function fighterState(id, star, rates, hpMul) {
    const c = fighters[id];
    const hp = Math.floor(Math.floor(c.hp * healthAttack[star]) * hpMul);
    return {id, star, rates, hp, maxHp:hp, atk:c.atk*healthAttack[star], def:c.def*defenseSkill[star],
      sp:0, lastCast:-3, effects:[], passiveUsed:false, refillAt:Infinity, combo:0};
  }

  function amount(unit, type, sum = false) {
    let n = 0;
    for (const e of unit.effects) if (e.type === type) n = sum ? n+e.value : Math.max(n,e.value);
    return n;
  }

  function addEffect(unit, type, value, time, duration) {
    unit.effects.push({type, value, end:time+duration});
  }

  function hit(unit, damage) {
    let left = damage * (1 - Math.min(0.95,amount(unit,'dmgReduction')));
    const reflected = left * amount(unit,'reflect');
    for (const e of unit.effects) if (e.type === 'barrier' && left > 0) {
      const absorbed = Math.min(e.value,left);
      e.value -= absorbed;
      left -= absorbed;
    }
    unit.hp -= left;
    return {damage:left, reflected};
  }

  function comboOf(unit) {
    return amount(unit,'comboLock') ? 0 : clamp(unit.combo,0,20);
  }

  function cast(unit, foe, tier, time) {
    const skill = fighters[unit.id][tier];
    if (unit.sp < skill.cost || time-unit.lastCast < 3 || amount(unit,'stun')) return;
    unit.sp -= skill.cost;
    unit.lastCast = time;
    let direct = 0;
    for (const effect of skill.effects) {
      let {type, value, duration = 0} = effect;
      if (['damage','heal','barrier','dot','reflect','dmgReduction'].includes(type)) value *= defenseSkill[unit.star];
      if (unit.star === 5) {
        if (unit.id === 'samurai' && tier === 'mid' && foe.hp <= foe.maxHp/2 && type === 'damage') value *= 1.15;
        if (unit.id === 'yamabushi' && type === 'dot') duration += 0.5;
        if (unit.id === 'ninja' && tier === 'mid' && type === 'stun') duration = 0.9;
        if (unit.id === 'oni' && tier === 'mid' && type === 'lifesteal') value = 0.57;
        if (unit.id === 'miko' && tier === 'ult' && type === 'dmgReduction') value = 0.4;
        if (unit.id === 'shogun' && tier === 'ult' && type === 'reflect') value = 0.24;
        if (unit.id === 'raijin' && tier === 'ult' && type === 'spRefill') value = 50;
        if (unit.id === 'tengu' && tier === 'mid' && type === 'atkBuff') duration = 11;
        if (unit.id === 'fujin' && tier === 'mid' && type === 'atkBuff') duration = 12;
        if (unit.id === 'hannya' && tier === 'mid' && type === 'atkDebuff') duration = 15;
        if (unit.id === 'seiryu' && tier === 'mid' && type === 'comboGuard') duration = 7;
      }
      switch (type) {
        case 'damage': {
          const h = hit(foe, Math.round(value) * (effect.comboScale ? 1+0.025*comboOf(unit) : 1));
          direct = h.damage;
          unit.hp -= h.reflected;
          break;
        }
        case 'lifesteal': unit.hp = Math.min(unit.maxHp, unit.hp + direct*value); break;
        case 'heal': unit.hp = Math.min(unit.maxHp, unit.hp + Math.round(value)); break;
        case 'spRefill': unit.sp = Math.min(100,unit.sp + value); break;
        case 'spDrain': foe.sp = Math.max(0,foe.sp-value); break;
        case 'comboBoost': if (!amount(unit,'comboLock')) unit.combo = Math.min(20,unit.combo+value); break;
        case 'comboReset': foe.combo = 0; break;
        case 'comboLock':
          foe.combo = 0;
          addEffect(foe,type,1,time,duration);
          if (unit.id === 'onmyoji' && unit.star === 5) addEffect(foe,'spCut',0.5,time,duration);
          break;
        case 'dot': case 'atkDebuff': case 'stun': addEffect(foe,type,value,time,duration); break;
        default: addEffect(unit,type,type === 'comboGuard' ? 1 : value,time,duration);
      }
    }
    if (unit.id === 'kyuubi' && unit.star === 5 && tier === 'ult') unit.refillAt = time+8;
  }

  function advance(unit, time, dt) {
    unit.effects = unit.effects.filter(e => e.end > time);
    unit.hp -= amount(unit,'dot',true)*dt;
    if (unit.refillAt <= time) { unit.sp = Math.min(100,unit.sp+20); unit.refillAt = Infinity; }
    if (unit.id === 'busou' && unit.star === 5 && !unit.passiveUsed && unit.hp > 0 && unit.hp <= 0.3*unit.maxHp) {
      unit.passiveUsed = true;
      addEffect(unit,'barrier',300,time,4);
    }
  }

  function normal(unit, foe, dt) {
    if (amount(unit,'stun')) return 0;
    const atk = Math.max(0,unit.atk + amount(unit,'atkBuff') - amount(unit,'atkDebuff',true));
    if (amount(unit,'comboLock')) unit.combo = 0;
    else {
      const breaks = amount(unit,'comboGuard') ? 0 : 1-unit.rates.clean;
      unit.combo = clamp(unit.combo + unit.rates.words*dt*(unit.rates.completed-breaks*unit.combo),0,20);
    }
    const combo = comboOf(unit);
    unit.sp = Math.min(100,unit.sp+unit.rates.sp*(1-amount(unit,'spCut'))*dt);
    return dt*unit.rates.base*(1+0.025*combo)*atk/foe.def;
  }

  // Give every member the same reference opponent. Count damage dealt over
  // their time on the field; renew the reference HP gauge when it is exhausted.
  function benchmark(id, star, rates, hp, reference, tier) {
    const me = fighterState(id,star,rates,hp);
    const foe = fighterState('samurai',0,reference,1);
    const dt = 0.25;
    let score = 0;
    for (let time=0; time<180 && me.hp>0; time+=dt) {
      const previous = foe.hp;
      advance(me,time,dt);
      advance(foe,time,dt);
      if (me.hp > 0) {
        const attack = normal(me,foe,dt), incoming = normal(foe,me,dt);
        me.hp -= hit(foe,attack).reflected;
        foe.hp -= hit(me,incoming).reflected;
        if (tier && me.hp>0) cast(me,foe,tier,time);
        if (tier && foe.hp>0 && me.hp>0) cast(foe,me,tier,time);
      }
      score += previous - foe.hp;
      if (foe.hp <= 0) foe.hp = foe.maxHp - ((-foe.hp) % foe.maxHp);
    }
    return score;
  }

  async function prepareScores(room, players, choices, mode) {
    const rules = room.rules ?? {};
    const roster = rules.roster ?? {mode:'free'};
    const all = [...players.values()];
    const reference = typingRates(all.reduce((n,p)=>n+p.wpm,0)/all.length,
      all.reduce((n,p)=>n+p.accuracy,0)/all.length, rules.missPenalty);
    let lastYield = performance.now();
    for (const seat of room.seats) {
      const player = players.get(seat.occupant.userId);
      const ids = roster.mode === 'random' ? Object.keys(fighters) :
        [roster.mode === 'fixed' ? roster.fixedCharId : player.charId];
      requireThat(ids.every(id=>Object.hasOwn(fighters,id)), '未対応のキャラが含まれています。');
      const rates = typingRates(player.wpm,player.accuracy,rules.missPenalty);
      const loadouts = ids.map(id=>({id, star:starFor(player,id,rules.star)}));
      player.loadout = loadouts.length === 1 ? characterNames.get(ids[0])+' '+loadouts[0].star+'凸' :
        'ランダム14体平均（'+Math.min(...loadouts.map(x=>x.star))+'～'+Math.max(...loadouts.map(x=>x.star))+'凸）';
      player.scores = new Map();
      const multipliers = mode === 'seats' ? room.hp : [room.hp[seat.team-1], ...choices[seat.team-1]];
      for (const hp of new Set(multipliers)) {
        let sum = 0;
        for (const {id,star} of loadouts) {
          sum += rules.noUltimate ? benchmark(id,star,rates,hp,reference,null) :
            (benchmark(id,star,rates,hp,reference,'mid')+benchmark(id,star,rates,hp,reference,'ult'))/2;
          if (performance.now()-lastYield>30) { await pause(0); lastYield = performance.now(); }
        }
        player.scores.set(hp,sum/loadouts.length);
      }
    }
  }

  function profileStats(profile, occupant) {
    requireThat(profile?.id === occupant.userId, occupant.username + ' のプロフィールを確認できません。');
    const growth = profile.growth;
    const recentWpm = growth?.recent?.avgWpm;
    const ready = growth?.ready === true && Number.isFinite(recentWpm) && recentWpm > 0;
    const wpm = ready ? recentWpm : profile.perf?.avgWpm;
    requireThat(Number.isFinite(wpm) && wpm > 0, occupant.username + ' の平均WPMがまだありません。');
    let source = ready ? '直近10戦平均' : '今季平均・暫定';
    if (!ready && growth?.ready === false && Number.isInteger(growth.required) &&
        Number.isInteger(growth.battles) && growth.required > growth.battles) {
      source += '／比較表示まであと' + (growth.required - growth.battles) + '戦';
    }
    const charId = profile.equip?.charId || 'samurai';
    const enhancements = profile.enhancements ?? {};
    const accuracy = profile.perf?.avgAcc;
    const hasAccuracy = Number.isFinite(accuracy) && accuracy > 0 && accuracy <= 100;
    return {wpm, source, charId, enhancements, accuracy:hasAccuracy ? accuracy/100 : 0.95, hasAccuracy};
  }

  async function recent(room) {
    const entries = await Promise.all(room.seats.map(async ({occupant}) => {
      const url = new URL('/api/user/public-profile', location.origin);
      url.searchParams.set('userId', occupant.userId);
      const response = await fetch(url, {
        credentials:'same-origin', cache:'no-store', signal:AbortSignal.timeout(10000)
      });
      requireThat(response.ok, occupant.username + ' のプロフィールを取得できません（HTTP ' + response.status + '）。');
      return [occupant.userId, profileStats(await response.json(), occupant)];
    }));
    return new Map(entries);
  }

  function strength(seats, ids, players, hp) {
    const total = [0,0];
    seats.forEach((seat,i) => { total[seat.team-1] += players.get(ids[i]).scores.get(hp[seat.team-1]); });
    return total;
  }

  // A relative gap avoids preferring a pair of smaller HP multipliers solely
  // because both sides' absolute numbers became smaller.
  function gap([a,b]) { return Math.abs(a-b) / Math.max(a,b,1e-9); }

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

  function hpChoices(room, locked) {
    return room.sliders.map((s,i) => {
      if (locked[i]) return [room.hp[i]];
      const low = +s.min, high = +s.max, step = +s.step;
      const count = Math.round((high-low)/step);
      requireThat(low > 0 && step > 0 && count >= 0 && count <= 100, 'HP倍率の範囲が未対応です。');
      return Array.from({length:count+1}, (_,i) => +(low+i*step).toFixed(4));
    });
  }

  function solve(room, players, mode, choices) {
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
    const locks = element('div');
    const hpLocks = [1,2].map(team => {
      const label = element('label');
      label.style.marginRight = '1em';
      const input = element('input');
      input.type = 'checkbox';
      input.addEventListener('change', () => message('固定する倍率を変更しました。もう一度計算してください。'));
      label.append(input, element('span',' チーム'+team+'のHP倍率を固定'));
      locks.append(label);
      return input;
    });
    box.append(element('strong','装備・凸数・打鍵速度で戦力を調整'),controls,locks,info);
    section.append(box);
    let busy = false;
    function setBusy(value) {
      busy = value;
      for (const b of [...controls.children,...hpLocks]) b.disabled = value;
    }

    async function preview(mode) {
      if (busy) return;
      setBusy(true);
      message('対戦席のプレイヤーのプロフィールを取得中…');
      try {
        const room = readRoom(dialog);
        requireThat(equal(readHp(room.rules), room.hp), '手動で変更したHP倍率の反映後に計算してください。');
        const players = await recent(room);
        const ids = idsOf(room.seats);
        assertCurrent(dialog, room, ids);
        const locked = hpLocks.map(input=>input.checked);
        const choices = hpChoices(room, locked);
        message('キャラ・凸数・HP倍率の組み合わせを比較中…');
        await prepareScores(room,players,choices,mode);
        assertCurrent(dialog, room, ids);
        const plan = solve(room, players, mode, choices);
        const before = strength(room.seats, ids, players, room.hp);
        const lines = ['推定戦力は、同じ基準相手に倒されるまでの与ダメージ合計（最長180秒）。',
          room.rules?.noUltimate ? '必殺技禁止：通常打鍵と固有の自動効果で比較。' :
          '必殺技あり：中技優先・奥義優先の2通りを平均。'];
        if (room.rules?.roster?.mode === 'random') lines.push('抽選前の見積もり：14体を等確率と仮定。');
        for (const team of [1,2]) {
          const seats = room.seats.map((s,i) => ({s,id:plan.order[i]})).filter(x => x.s.team === team);
          const names = seats.map(({s,id}) => {
            const who = room.seats[ids.indexOf(id)].occupant;
            const tag = room.format === '2v2' ? (s.slotIndex === 0 ? '先発 ' : '控え ') : '';
            const p = players.get(id);
            return tag + who.username + '（' + p.source + ' ' + fmt(p.wpm) + ' WPM／' + p.loadout + '／正答率' + fmt(p.accuracy*100) + '%' + (p.hasAccuracy ? '' : '仮定') + '）';
          });
          const t = team-1;
          lines.push('チーム' + team + '　' + names.join('、') +
            '\n　HP ×' + room.hp[t].toFixed(1) + ' → ×' + plan.hp[t].toFixed(1) +
            '　推定戦力 ' + fmt(before[t]) + ' → ' + fmt(plan.power[t]));
        }
        lines.push('推定戦力差　' + fmt(100*gap(before)) + '% → ' + fmt(100*gap(plan.power)) + '%');
        const changed = !equal(ids,plan.order) || !equal(room.hp,plan.hp);
        if (!changed) lines.push(mode === 'hp' && locked.every(Boolean) ? '両チームのHP倍率が固定されています。' : '現在の設定が候補の中で最も均等です。');
        message(lines.join('\n'));
        if (changed && !room.canApply) info.append(element('p', '変更はルームホストが適用できます。'));
        if (changed && room.canApply) info.append(button(mode === 'seats' ? 'この編成に入れ替える' : 'このHP倍率を適用', async event => {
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

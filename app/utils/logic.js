// app/utils/logic.js
// 面談を自動で組むロジック。画面にも保存にも触らない、計算だけのファイル
//
// 決まり（優先度の高い順）
// 1. できるだけ多くの生徒を入れる
// 2. 使う日数をできるだけ少なくする
// 3. 同じ日の面談をなるべく続けて並べ、すき間（休憩）を短くする
// 「休憩時間を最小化」では、2 を「最小の日数 + 1日まで」にゆるめて、3 を優先する
//
// 全部の組み合わせを試すと人数が増えたときに終わらないので、
// 時間の上限（初期値 1.5 秒）を設け、それまでに見つけたいちばん良い案を返す

// 指定された時間帯を、面談の長さの枠に区切る。始まりは step 分ずつずらす（初期値 15 分）
// 例：16:00〜17:30、45分、15分刻み → 16:00, 16:15, 16:30, 16:45 の4枠
export const generateSlots = (start, end, durationMinutes, stepMinutes = 15) => {
  const slots = [];
  const duration = (durationMinutes > 0 ? durationMinutes : 30) * 60000;
  const step = (stepMinutes > 0 ? stepMinutes : 15) * 60000;
  const endTime = new Date(end).getTime();
  for (let t = new Date(start).getTime(); t + duration <= endTime; t += step) {
    slots.push({ start: new Date(t), end: new Date(t + duration) });
  }
  return slots;
};

// 重なっている・つながっている時間帯を1つにまとめる（16:00〜17:00 と 17:00〜18:00 → 16:00〜18:00）
// 生徒が時間を分けて入れても、境目をまたぐ面談を候補にできるようにする
export const mergeRanges = (ranges) => {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) {
      if (r.end > last.end) last.end = new Date(r.end);
    } else {
      merged.push({ start: new Date(r.start), end: new Date(r.end) });
    }
  }
  return merged;
};

const dayKey = (d) => d.toDateString();

// allCandidates: { studentId, start, end, ... } の一覧（生徒が行けて、講師も空いている枠）
// 返り値: 選んだ候補の一覧（1人1件まで）
export const optimizeAlg = (allCandidates, maxLimit = 0, algorithm = "minimizeDays", options = {}) => {
  const limit = maxLimit > 0 ? maxLimit : Infinity; // 1日の上限（0 は上限なし）
  const now = options.now ?? (() => Date.now());
  let deadline = now() + (options.timeLimitMs ?? 1500);

  // ---------- 下ごしらえ：生徒ごとに候補をまとめる（同じ生徒・同じ始まりの重複は1つに） ----------
  const byStudent = new Map();
  for (const c of allCandidates) {
    const key = String(c.studentId);
    if (!byStudent.has(key)) byStudent.set(key, new Map());
    const slots = byStudent.get(key);
    const s = new Date(c.start).getTime();
    if (!slots.has(s)) slots.set(s, { c, day: dayKey(new Date(c.start)), s, e: new Date(c.end).getTime() });
  }
  const cands = [...byStudent.values()].map((m) => [...m.values()].sort((a, b) => a.s - b.s));
  const n = cands.length;
  if (n === 0) return [];
  const everyone = cands.map((_, i) => i);
  const allDays = [...new Set(cands.flat().map((x) => x.day))];

  let ticks = 0;
  let timedOut = false;
  const outOfTime = (force = false) => {
    if (timedOut) return true;
    if ((force || ++ticks % 256 === 0) && now() > deadline) timedOut = true;
    return timedOut;
  };

  // placement[i] = 生徒 i の枠（入れていなければ null）
  // その日の上限と、ほかの面談との重なりを確かめる。except の生徒は数えない
  const fits = (placement, cand, except) => {
    let count = 0;
    for (let i = 0; i < placement.length; i++) {
      const p = placement[i];
      if (!p || i === except || p.day !== cand.day) continue;
      count++;
      if (cand.s < p.e && p.s < cand.e) return false;
    }
    return count < limit;
  };

  const usedDays = (placement) => new Set(placement.filter(Boolean).map((p) => p.day));

  // すき間の合計：日ごとに（最後の終わり − 最初の始まり − 面談の合計）
  const idleOf = (placement) => {
    const byDay = new Map();
    for (const p of placement) {
      if (!p) continue;
      const d = byDay.get(p.day) ?? { first: Infinity, last: -Infinity, sum: 0 };
      d.first = Math.min(d.first, p.s);
      d.last = Math.max(d.last, p.e);
      d.sum += p.e - p.s;
      byDay.set(p.day, d);
    }
    let idle = 0;
    for (const d of byDay.values()) idle += d.last - d.first - d.sum;
    return idle;
  };

  // 決まった日の中で、who の全員を入れる。入らなければ null。
  // 候補の少ない生徒から順に入れ、詰まったら1つ戻ってやり直す（バックトラック）
  const place = (who, allowed) => {
    const opts = new Map(who.map((i) => [i, cands[i].filter((x) => allowed.has(x.day))]));
    if ([...opts.values()].some((o) => o.length === 0)) return null;
    const order = [...who].sort((a, b) => opts.get(a).length - opts.get(b).length);
    const placement = new Array(n).fill(null);
    const dfs = (k) => {
      if (k === order.length) return true;
      if (outOfTime()) return false;
      const i = order[k];
      for (const cand of opts.get(i)) {
        if (!fits(placement, cand, i)) continue;
        placement[i] = cand;
        if (dfs(k + 1)) return true;
        placement[i] = null;
      }
      return false;
    };
    return dfs(0) ? placement : null;
  };

  // 全員は入らないとき：できるだけ多くの生徒が入る組み方を探す（入れる／入れないを試し、届かない枝は打ち切る）
  const maxCoverage = () => {
    const order = [...everyone].sort((a, b) => cands[a].length - cands[b].length);
    const placement = new Array(n).fill(null);
    for (const i of order) {
      const cand = cands[i].find((x) => fits(placement, x, i));
      if (cand) placement[i] = cand;
    }
    let best = placement.slice();
    let bestCount = best.filter(Boolean).length;
    placement.fill(null);
    const dfs = (k, count) => {
      if (count + (order.length - k) <= bestCount) return;
      if (k === order.length || outOfTime()) {
        if (count > bestCount) {
          bestCount = count;
          best = placement.slice();
        }
        return;
      }
      const i = order[k];
      for (const cand of cands[i]) {
        if (!fits(placement, cand, i)) continue;
        placement[i] = cand;
        dfs(k + 1, count + 1);
        placement[i] = null;
        if (bestCount === order.length) return;
      }
      dfs(k + 1, count); // この生徒は入れない
    };
    dfs(0, 0);
    return best;
  };

  // 使う日を1日ずつ減らせるだけ減らす（人の少ない日から、なくせるか試す）
  const reduceDays = (who, placement) => {
    let current = placement;
    let changed = true;
    while (changed && !outOfTime()) {
      changed = false;
      const used = usedDays(current);
      const byCount = [...used].sort(
        (a, b) => current.filter((p) => p?.day === a).length - current.filter((p) => p?.day === b).length,
      );
      for (const d of byCount) {
        const next = place(who, new Set([...used].filter((x) => x !== d)));
        if (next) {
          current = next;
          changed = true;
          break;
        }
      }
    }
    return current;
  };

  // すき間を減らす：使ってよい日の中で、1人を別の枠に動かす／邪魔な1人と2人同時に動かす、を減らなくなるまで繰り返す
  const improveIdle = (who, placement, allowed) => {
    const current = placement.slice();
    const days = allowed ?? usedDays(current);
    let idle = idleOf(current);
    const blocker = (cand, i) => {
      let found = -1;
      for (const j of who) {
        const p = current[j];
        if (j === i || !p || p.day !== cand.day || !(cand.s < p.e && p.s < cand.e)) continue;
        if (found !== -1) return -2; // 2人以上と重なる
        found = j;
      }
      return found;
    };
    const tryMove = (i) => {
      const before = current[i];
      for (const cand of cands[i]) {
        if (!days.has(cand.day) || cand === before) continue;
        if (fits(current, cand, i)) {
          current[i] = cand;
          const next = idleOf(current);
          if (next < idle) {
            idle = next;
            return true;
          }
          current[i] = before;
          continue;
        }
        const j = blocker(cand, i);
        if (j < 0) continue;
        const beforeJ = current[j];
        current[j] = null;
        if (!fits(current, cand, i)) {
          current[j] = beforeJ;
          continue;
        }
        current[i] = cand;
        for (const candJ of cands[j]) {
          if (!days.has(candJ.day) || candJ === beforeJ || !fits(current, candJ, j)) continue;
          current[j] = candJ;
          const next = idleOf(current);
          if (next < idle) {
            idle = next;
            return true;
          }
          current[j] = null;
        }
        current[i] = before;
        current[j] = beforeJ;
      }
      return false;
    };
    let changed = true;
    while (changed && idle > 0 && !outOfTime(true)) {
      changed = false;
      for (const i of who) {
        if (outOfTime(true)) break;
        if (tryMove(i)) changed = true;
      }
    }
    return current;
  };

  // m 日の組み合わせを試し、who の全員が入る組み方を返す。
  // firstOnly：最初に見つかったもので止める。そうでなければ、すき間が idleToBeat より少ない中でいちばん少ないもの
  const searchSize = (who, m, { firstOnly, idleToBeat }) => {
    if (m > allDays.length) return null;
    // 日ごとに「来られる生徒」を BigInt のビットで表す（ふるい用）
    const bit = new Map(who.map((i, k) => [i, 1n << BigInt(k)]));
    const full = who.reduce((acc, i) => acc | bit.get(i), 0n);
    const maskOf = (d) => who.reduce((acc, i) => (cands[i].some((x) => x.day === d) ? acc | bit.get(i) : acc), 0n);
    const dayList = [...allDays].map((d) => ({ d, mask: maskOf(d) }));
    dayList.sort((a, b) => popcount(b.mask) - popcount(a.mask)); // 多く来られる日から試す
    const suffix = new Array(dayList.length + 1).fill(0n);
    for (let k = dayList.length - 1; k >= 0; k--) suffix[k] = suffix[k + 1] | dayList[k].mask;

    let best = null;
    let bestIdle = idleToBeat;
    let done = false;
    const chosen = [];
    const stop = () => done || outOfTime() || bestIdle === 0;
    const choose = (from, acc) => {
      if (stop()) return;
      if (chosen.length === m) {
        if (acc !== full) return;
        const allowed = new Set(chosen.map((k) => dayList[k].d));
        const placed = place(who, allowed);
        if (!placed) return;
        const improved = improveIdle(who, placed, allowed);
        const idle = idleOf(improved);
        if (firstOnly || idle < bestIdle) {
          best = improved;
          bestIdle = idle;
        }
        if (firstOnly) done = true;
        return;
      }
      for (let k = from; k <= dayList.length - (m - chosen.length); k++) {
        if ((acc | suffix[k]) !== full) return; // 残りの日を全部足しても全員そろわない
        chosen.push(k);
        choose(k + 1, acc | dayList[k].mask);
        chosen.pop();
        if (stop()) return;
      }
    };
    choose(0, 0n);
    return best;
  };

  // ---------- 本体 ----------
  // ステップ1：全員入るか。入らなければ、できるだけ多く入る生徒にしぼる
  let start = place(everyone, new Set(allDays));
  if (!start) start = maxCoverage();
  const who = everyone.filter((i) => start[i]);

  // ステップ2：日を1日ずつ減らし、すき間を詰める（時間切れでもこの案は返せる）
  let best = improveIdle(who, reduceDays(who, start));
  let bestDays = usedDays(best).size;

  // ステップ3：今より少ない日数を、少ないほうから試す。見つかればそれが最小
  for (let m = Math.ceil(who.length / Math.min(limit, who.length || 1)); m < bestDays; m++) {
    const found = searchSize(who, m, { firstOnly: true, idleToBeat: Infinity });
    if (timedOut) break;
    if (found) {
      best = found;
      bestDays = m;
      break;
    }
  }

  // ステップ4：同じ日数のほかの組み合わせで、すき間がもっと短いものを探す
  if (!timedOut && idleOf(best) > 0) {
    const better = searchSize(who, bestDays, { firstOnly: false, idleToBeat: idleOf(best) });
    if (better) best = better;
  }

  // 「休憩時間を最小化」：1日まで増やしてよいので、すき間がもっと短くなるなら、そちらにする
  if (algorithm === "minimizeBreaks" && idleOf(best) > 0 && bestDays + 1 <= allDays.length) {
    // 追加の探索にも、同じ長さの時間の上限を使う
    deadline = now() + (options.timeLimitMs ?? 1500);
    timedOut = false;
    const alt = searchSize(who, bestDays + 1, { firstOnly: false, idleToBeat: idleOf(best) });
    if (alt && idleOf(alt) < idleOf(best)) best = alt;
  }

  return best.filter(Boolean).map((p) => p.c);
};

const popcount = (x) => {
  let c = 0;
  while (x > 0n) {
    c += Number(x & 1n);
    x >>= 1n;
  }
  return c;
};

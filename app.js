const STORAGE_KEY = "quest_deck_save_v1";

const DIFF_LABELS = { 1: "EASY", 2: "MEDIUM", 3: "HARD", 4: "BOSS" };
const DIFF_MULTIPLIERS = { 1: 1.0, 2: 1.5, 3: 2.25, 4: 3.5 };
const PENALTY_MULTIPLIERS = { 1: 0.5, 2: 0.8, 3: 1.1, 4: 1.5 };

const SHOP_ITEMS = [
  {
    id: "streak_shield",
    name: "Streak Shield",
    kind: "consumable",
    cost: 120,
    description: "Auto-absorbs 1 missed calendar day so your streak stays alive.",
  },
  {
    id: "xp_elixir",
    name: "2x XP Elixir",
    kind: "consumable",
    cost: 90,
    description: "Drink before a clear to double XP on the next quest or Boss kill.",
  },
  {
    id: "theme_nether",
    name: "Nether Crimson",
    kind: "theme",
    theme_key: "nether",
    cost: 200,
    description: "Obsidian and molten ember HUD palette.",
  },
  {
    id: "theme_ender",
    name: "Ender Void",
    kind: "theme",
    theme_key: "ender",
    cost: 300,
    description: "Deep void purple with end-pearl glow.",
  },
  {
    id: "theme_hades",
    name: "Underworld Gold",
    kind: "theme",
    theme_key: "hades",
    cost: 450,
    description: "Olympian bronze, blood ruby, and forged gold.",
  },
];

const SHOP_BY_ID = Object.fromEntries(SHOP_ITEMS.map((item) => [item.id, item]));

// ---------- Local Database (replaces SQLite + FastAPI) ----------
function defaultPlayer() {
  return {
    id: 1,
    name: "",
    level: 1,
    xp: 0,
    total_score: 0,
    streak_count: 0,
    last_completed_date: null,
    gold: 0,
    streak_shields: 0,
    xp_elixirs: 0,
    elixir_active: 0,
    active_theme: "default",
    unlocked_themes: ["default"],
    total_cleared: 0,
    bosses_defeated: 0,
    highest_streak: 0,
    total_gold_earned: 0,
    total_failed: 0,
    total_xp_lost: 0,
  };
}

function loadDb() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { nextTaskId: 1, nextSubId: 1, player: defaultPlayer(), tasks: [], subtasks: [] };
    }
    const parsed = JSON.parse(raw);
    const player = { ...defaultPlayer(), ...(parsed.player || {}) };
    if (!Array.isArray(player.unlocked_themes) || !player.unlocked_themes.includes("default")) {
      player.unlocked_themes = ["default"];
    }
    return {
      nextTaskId: Number(parsed.nextTaskId) || 1,
      nextSubId: Number(parsed.nextSubId) || 1,
      player,
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      subtasks: Array.isArray(parsed.subtasks) ? parsed.subtasks : [],
    };
  } catch {
    return { nextTaskId: 1, nextSubId: 1, player: defaultPlayer(), tasks: [], subtasks: [] };
  }
}

function saveDb(db) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function nowUnixSec() {
  return Math.floor(Date.now() / 1000);
}

// Uses local calendar date (matches Python date.today(), avoids UTC midnight shift)
function todayIsoLocal(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function calendarDaysBetween(isoA, isoB) {
  if (!isoA || !isoB) return null;
  const partsA = isoA.split("-").map(Number);
  const partsB = isoB.split("-").map(Number);
  if (partsA.length !== 3 || partsB.length !== 3 || partsA.some(isNaN) || partsB.some(isNaN)) {
    return null;
  }
  const utcA = Date.UTC(partsA[0], partsA[1] - 1, partsA[2]);
  const utcB = Date.UTC(partsB[0], partsB[1] - 1, partsB[2]);
  return Math.round((utcB - utcA) / 86400000);
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ---------- Game Rules ----------
function getTier(level) {
  if (level <= 10) return "Peasant Rabble";
  if (level <= 25) return "Apprentice";
  if (level <= 35) return "Scholar";
  if (level <= 45) return "Duke";
  if (level <= 70) return "King";
  return "Emperor";
}

function xpForNextLevel(level) {
  return 100 + (level - 1) * 35;
}

function getStreakMultiplier(streak) {
  const capped = Math.min(Math.max(streak, 0), 15);
  return Math.round((1.0 + capped * 0.1) * 100) / 100;
}

function getEffectiveStreak(streakCount, lastCompletedDate, streakShields) {
  if (!lastCompletedDate || streakCount <= 0) return { effectiveStreak: 0, shieldPending: 0 };
  const daysGap = calendarDaysBetween(lastCompletedDate, todayIsoLocal());
  if (daysGap === null) return { effectiveStreak: 0, shieldPending: 0 };
  if (daysGap <= 1) return { effectiveStreak: streakCount, shieldPending: 0 };
  const missedDays = daysGap - 1;
  if (streakShields >= missedDays) {
    return { effectiveStreak: streakCount, shieldPending: missedDays };
  }
  return { effectiveStreak: 0, shieldPending: 0 };
}

function computeRewards(level, difficulty, streak) {
  const levelScale = 1.0 + (level - 1) * 0.15;
  const diffMult = DIFF_MULTIPLIERS[difficulty] || 1.0;
  const streakMult = getStreakMultiplier(streak);
  return {
    score: Math.round(100 * levelScale * diffMult * streakMult),
    xp: Math.round(50 * levelScale * diffMult * streakMult),
    gold: Math.round(25 * levelScale * diffMult * streakMult),
  };
}

function computePenaltyXp(level, difficulty) {
  const levelScale = 1.0 + (level - 1) * 0.15;
  const diffMult = DIFF_MULTIPLIERS[difficulty] || 1.0;
  const penMult = PENALTY_MULTIPLIERS[difficulty] || 0.5;
  return Math.max(10, Math.round(50 * levelScale * diffMult * penMult));
}

function applyXpGain(level, xp, xpGain) {
  let newLevel = level;
  let newXp = xp + xpGain;
  while (newXp >= xpForNextLevel(newLevel)) {
    newXp -= xpForNextLevel(newLevel);
    newLevel += 1;
  }
  return { newLevel, newXp };
}

function applyXpLoss(level, xp, xpLoss) {
  let newLevel = level;
  let newXp = xp;
  let remaining = Math.max(0, xpLoss);
  while (remaining > 0) {
    if (newXp >= remaining) {
      newXp -= remaining;
      remaining = 0;
    } else {
      remaining -= newXp;
      if (newLevel > 1) {
        newLevel -= 1;
        newXp = xpForNextLevel(newLevel);
      } else {
        newXp = 0;
        remaining = 0;
      }
    }
  }
  return { newLevel, newXp, deleveled: newLevel < level };
}

function advanceStreak(player) {
  const todayStr = todayIsoLocal();
  const lastDate = player.last_completed_date;
  const currentStreak = player.streak_count;
  const shields = player.streak_shields;

  if (lastDate === todayStr) {
    return { newStreak: Math.max(currentStreak, 1), newShields: shields, streakIncreased: false, shieldsUsed: 0 };
  }
  if (!lastDate) {
    return { newStreak: 1, newShields: shields, streakIncreased: true, shieldsUsed: 0 };
  }

  const daysGap = calendarDaysBetween(lastDate, todayStr);
  if (daysGap === null) {
    return { newStreak: 1, newShields: shields, streakIncreased: true, shieldsUsed: 0 };
  }
  if (daysGap === 1) {
    return { newStreak: currentStreak + 1, newShields: shields, streakIncreased: true, shieldsUsed: 0 };
  }
  if (daysGap > 1) {
    const missedDays = daysGap - 1;
    if (shields >= missedDays) {
      return {
        newStreak: currentStreak + 1,
        newShields: shields - missedDays,
        streakIncreased: true,
        shieldsUsed: missedDays,
      };
    }
  }
  return { newStreak: 1, newShields: shields, streakIncreased: true, shieldsUsed: 0 };
}

function rollLootChest(level, difficulty) {
  const levelScale = 1.0 + (level - 1) * 0.15;
  if (difficulty === 4) {
    return { label: "BOSS CHEST", bonus_gold: Math.round(randInt(45, 95) * levelScale) };
  }
  if (difficulty === 3 && Math.random() < 0.3) {
    return { label: "LOOT CHEST", bonus_gold: Math.round(randInt(25, 55) * levelScale) };
  }
  return null;
}

function processOverdueTasks(db) {
  const nowTs = nowUnixSec();
  const overdue = db.tasks
    .filter((t) => !t.completed && !t.failed && t.due_at !== null && t.due_at <= nowTs)
    .sort((a, b) => a.due_at - b.due_at);

  if (overdue.length === 0) return [];

  const p = db.player;
  const penalties = [];

  for (const task of overdue) {
    const oldLevel = p.level;
    const oldTier = getTier(oldLevel);
    const xpLoss = computePenaltyXp(oldLevel, task.difficulty);
    const { newLevel, newXp, deleveled } = applyXpLoss(oldLevel, p.xp, xpLoss);
    const newTier = getTier(newLevel);

    p.level = newLevel;
    p.xp = newXp;
    p.total_failed += 1;
    p.total_xp_lost += xpLoss;

    task.failed = 1;
    task.lost_xp = xpLoss;

    penalties.push({
      task_id: task.id,
      title: task.title,
      difficulty: task.difficulty,
      lost_xp: xpLoss,
      old_level: oldLevel,
      new_level: newLevel,
      deleveled,
      demoted: newTier !== oldTier,
      new_tier: newTier,
    });
  }
  return penalties;
}

function finishTaskReward(db, task) {
  const p = db.player;
  const oldLevel = p.level;
  const oldTier = getTier(oldLevel);

  const { newStreak, newShields, streakIncreased, shieldsUsed } = advanceStreak(p);
  const rewards = computeRewards(oldLevel, task.difficulty, newStreak);
  let scoreGained = rewards.score;
  let xpGained = rewards.xp;
  let goldGained = rewards.gold;

  let elixirUsed = false;
  if (p.elixir_active) {
    xpGained *= 2;
    p.elixir_active = 0;
    elixirUsed = true;
  }

  const chest = rollLootChest(oldLevel, task.difficulty);
  if (chest) goldGained += chest.bonus_gold;

  const { newLevel, newXp } = applyXpGain(oldLevel, p.xp, xpGained);
  const newTier = getTier(newLevel);

  task.completed = 1;
  task.hp = 0;
  task.earned_score = scoreGained;
  task.earned_gold = goldGained;

  p.level = newLevel;
  p.xp = newXp;
  p.total_score += scoreGained;
  p.streak_count = newStreak;
  p.last_completed_date = todayIsoLocal();
  p.gold += goldGained;
  p.streak_shields = newShields;
  p.total_cleared += 1;
  p.bosses_defeated += task.difficulty === 4 ? 1 : 0;
  p.highest_streak = Math.max(p.highest_streak, newStreak);
  p.total_gold_earned += goldGained;

  return {
    score_gained: scoreGained,
    xp_gained: xpGained,
    gold_gained: goldGained,
    chest,
    elixir_used: elixirUsed,
    is_boss: task.difficulty === 4,
    leveled_up: newLevel > oldLevel,
    tiered_up: newTier !== oldTier,
    new_level: newLevel,
    new_tier: newTier,
    new_streak: newStreak,
    streak_multiplier: getStreakMultiplier(newStreak),
    streak_increased: streakIncreased,
    shields_used: shieldsUsed,
  };
}

function buildState(db, penalties = []) {
  const { effectiveStreak, shieldPending } = getEffectiveStreak(
    db.player.streak_count,
    db.player.last_completed_date,
    db.player.streak_shields
  );
  const level = db.player.level;

  const player = {
    ...db.player,
    tier: getTier(level),
    xp_needed: xpForNextLevel(level),
    streak_count: effectiveStreak,
    streak_multiplier: getStreakMultiplier(effectiveStreak),
    shield_pending: shieldPending,
    completed_today: db.player.last_completed_date === todayIsoLocal(),
    unlocked_themes: [...db.player.unlocked_themes],
    highest_streak_multiplier: getStreakMultiplier(db.player.highest_streak),
  };

  const subsByTask = new Map();
  const sortedSubs = [...db.subtasks].sort((a, b) => a.id - b.id);
  for (const s of sortedSubs) {
    if (!subsByTask.has(s.task_id)) subsByTask.set(s.task_id, []);
    subsByTask.get(s.task_id).push({ ...s });
  }

  const rankBucket = (t) => (!t.completed && !t.failed ? 0 : t.failed ? 1 : 2);
  const tasks = [...db.tasks]
    .sort((a, b) => {
      const diff = rankBucket(a) - rankBucket(b);
      return diff !== 0 ? diff : b.id - a.id;
    })
    .map((t) => {
      const r = computeRewards(level, t.difficulty, effectiveStreak);
      return {
        ...t,
        dynamic_score: t.completed ? t.earned_score : r.score,
        dynamic_xp: r.xp,
        dynamic_gold: t.completed ? t.earned_gold : r.gold,
        penalty_xp: t.failed ? t.lost_xp : computePenaltyXp(level, t.difficulty),
        subtasks: subsByTask.get(t.id) || [],
      };
    });

  return {
    player,
    tasks,
    shop: SHOP_ITEMS,
    penalties,
  };
}

// ---------- UI State & DOM ----------
let currentLevel = 1;
let currentStreakMultiplier = 1.0;
let selectedDifficulty = 1;
let selectedTimerMode = "0";
let pendingBossSubs = [];
let toastTimer = null;
let modalSoundPlayed = false;

const nameModal = document.getElementById("name-modal");
const nameForm = document.getElementById("name-form");
const playerNameInput = document.getElementById("player-name-input");

const armoryModal = document.getElementById("armory-modal");
const openArmoryBtn = document.getElementById("open-armory");
const closeArmoryBtn = document.getElementById("close-armory");
const armoryGold = document.getElementById("armory-gold");
const armoryShields = document.getElementById("armory-shields");
const armoryElixirs = document.getElementById("armory-elixirs");
const elixirBar = document.getElementById("elixir-bar");
const elixirStatusText = document.getElementById("elixir-status-text");
const btnDrinkElixir = document.getElementById("btn-drink-elixir");
const shopList = document.getElementById("shop-list");

const statsModal = document.getElementById("stats-modal");
const openStatsBtn = document.getElementById("open-stats");
const closeStatsBtn = document.getElementById("close-stats");
const statsGrid = document.getElementById("stats-grid");

const hudName = document.getElementById("hud-name");
const hudTier = document.getElementById("hud-tier");
const hudLevel = document.getElementById("hud-level");
const hudXpText = document.getElementById("hud-xp-text");
const hudXpFill = document.getElementById("hud-xp-fill");
const hudStreak = document.getElementById("hud-streak");
const hudGold = document.getElementById("hud-gold");
const hudElixirPill = document.getElementById("hud-elixir-pill");
const hudStreakStatus = document.getElementById("hud-streak-status");
const hudScore = document.getElementById("hud-score");
const sfxToggle = document.getElementById("sfx-toggle");

const taskForm = document.getElementById("task-form");
const taskTitleInput = document.getElementById("task-title-input");
const diffButtons = document.querySelectorAll(".diff-btn");
const bossBuilder = document.getElementById("boss-builder");
const bossSubInput = document.getElementById("boss-sub-input");
const bossSubAddBtn = document.getElementById("boss-sub-add");
const bossSubChips = document.getElementById("boss-sub-chips");

const timerButtons = document.querySelectorAll(".timer-btn");
const customMinsInput = document.getElementById("custom-mins-input");
const penaltyPreview = document.getElementById("penalty-preview");
const previewScore = document.getElementById("preview-score");
const previewXp = document.getElementById("preview-xp");
const previewGold = document.getElementById("preview-gold");

const taskList = document.getElementById("task-list");
const questCount = document.getElementById("quest-count");
const toastBanner = document.getElementById("toast-banner");
const toastKicker = document.getElementById("toast-kicker");
const toastBody = document.getElementById("toast-body");

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function formatCountdown(secsLeft) {
  if (secsLeft <= 0) return "EXPIRED";
  const d = Math.floor(secsLeft / 86400);
  const h = Math.floor((secsLeft % 86400) / 3600);
  const m = Math.floor((secsLeft % 3600) / 60);
  const s = secsLeft % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function getSelectedMinutes() {
  if (selectedTimerMode === "custom") {
    const val = parseInt(customMinsInput.value, 10);
    return Number.isFinite(val) && val > 0 ? Math.min(val, 43200) : null;
  }
  const mins = parseInt(selectedTimerMode, 10);
  return mins > 0 ? mins : null;
}

function spawnFloatText(rect, text, variant, yOffset = 0) {
  if (!rect) return;
  const el = document.createElement("div");
  el.className = `float-text ${variant}`;
  el.textContent = text;
  el.style.left = `${rect.left + rect.width / 2}px`;
  el.style.top = `${Math.max(40, rect.top + yOffset)}px`;
  document.body.appendChild(el);
  el.addEventListener("animationend", () => el.remove());
}

function triggerShake(cardId) {
  const card = document.querySelector(`[data-task-id="${cardId}"]`);
  if (!card) return;
  card.classList.remove("shake");
  void card.offsetWidth;
  card.classList.add("shake");
}

function showPopup(kicker, message, isDanger = false) {
  toastKicker.textContent = kicker;
  toastBody.textContent = message;
  toastBanner.classList.toggle("danger", isDanger);
  toastBanner.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastBanner.classList.add("hidden");
  }, 4000);
}

function syncSfxButton() {
  const muted = window.arcadeSFX.muted;
  sfxToggle.textContent = muted ? "SFX: OFF" : "SFX: ON";
  sfxToggle.classList.toggle("muted", muted);
}

function updateRewardPreview() {
  const levelScale = 1.0 + (currentLevel - 1) * 0.15;
  const mult = DIFF_MULTIPLIERS[selectedDifficulty] || 1.0;
  const penMult = PENALTY_MULTIPLIERS[selectedDifficulty] || 0.5;

  const score = Math.round(100 * levelScale * mult * currentStreakMultiplier);
  const xp = Math.round(50 * levelScale * mult * currentStreakMultiplier);
  const gold = Math.round(25 * levelScale * mult * currentStreakMultiplier);

  previewScore.textContent = `+${score} PTS`;
  previewXp.textContent = `+${xp} XP`;
  previewGold.textContent = `+${gold} G`;

  const mins = getSelectedMinutes();
  if (mins) {
    const failXp = Math.max(10, Math.round(50 * levelScale * mult * penMult));
    penaltyPreview.textContent = `FAIL: -${failXp} XP`;
    penaltyPreview.classList.remove("hidden");
  } else {
    penaltyPreview.classList.add("hidden");
  }
}

function renderBossChips() {
  bossSubChips.innerHTML = pendingBossSubs
    .map(
      (label, i) => `
      <span class="sub-chip">
        ${escapeHtml(label)}
        <button type="button" onclick="removePendingSub(${i})" aria-label="Remove">x</button>
      </span>
    `
    )
    .join("");
}

window.removePendingSub = function (idx) {
  pendingBossSubs.splice(idx, 1);
  renderBossChips();
};

function addPendingSub() {
  const txt = bossSubInput.value.trim().slice(0, 80);
  if (!txt || pendingBossSubs.length >= 20) return;
  pendingBossSubs.push(txt);
  bossSubInput.value = "";
  window.arcadeSFX.playMinecraftEat({ bites: 1, baseFreq: 1350 });
  renderBossChips();
  bossSubInput.focus();
}

function renderArmory(player, shop) {
  armoryGold.textContent = `${player.gold.toLocaleString()} G`;
  armoryShields.textContent = `SHIELDS: ${player.streak_shields}`;
  armoryElixirs.textContent = `ELIXIRS: ${player.xp_elixirs}`;

  if (player.elixir_active || player.xp_elixirs > 0) {
    elixirBar.classList.remove("hidden");
    if (player.elixir_active) {
      elixirStatusText.textContent = "ACTIVE: Next clear gives 2x XP!";
      btnDrinkElixir.classList.add("hidden");
    } else {
      elixirStatusText.textContent = `${player.xp_elixirs}x 2x XP Elixir in bag`;
      btnDrinkElixir.classList.remove("hidden");
    }
  } else {
    elixirBar.classList.add("hidden");
  }

  const unlocked = new Set(player.unlocked_themes || ["default"]);
  shopList.innerHTML = shop
    .map((item) => {
      const canAfford = player.gold >= item.cost;
      if (item.kind === "theme") {
        const owned = unlocked.has(item.theme_key);
        const equipped = player.active_theme === item.theme_key;
        let btnHtml;
        if (equipped) {
          btnHtml = `<button type="button" class="btn-buy equipped" disabled>ACTIVE</button>`;
        } else if (owned) {
          btnHtml = `<button type="button" class="btn-buy" onclick="equipTheme('${item.theme_key}')">EQUIP</button>`;
        } else {
          btnHtml = `<button type="button" class="btn-buy" ${canAfford ? "" : "disabled"} onclick="buyItem('${item.id}')">${item.cost} G</button>`;
        }
        return `
          <div class="shop-item">
            <div class="shop-info">
              <h3>${escapeHtml(item.name)}</h3>
              <p>${escapeHtml(item.description)}</p>
            </div>
            ${btnHtml}
          </div>
        `;
      }
      return `
        <div class="shop-item">
          <div class="shop-info">
            <h3>${escapeHtml(item.name)}</h3>
            <p>${escapeHtml(item.description)}</p>
          </div>
          <button type="button" class="btn-buy" ${canAfford ? "" : "disabled"} onclick="buyItem('${item.id}')">${item.cost} G</button>
        </div>
      `;
    })
    .join("");
}

function renderStats(player) {
  statsGrid.innerHTML = `
    <div class="stat-tile"><div class="stat-label">QUESTS CLEARED</div><div class="stat-val">${player.total_cleared}</div></div>
    <div class="stat-tile"><div class="stat-label">BOSSES SLAIN</div><div class="stat-val">${player.bosses_defeated}</div></div>
    <div class="stat-tile"><div class="stat-label">PEAK STREAK</div><div class="stat-val gold">${player.highest_streak_multiplier.toFixed(1)}x</div></div>
    <div class="stat-tile"><div class="stat-label">GOLD EARNED</div><div class="stat-val gold">${player.total_gold_earned.toLocaleString()} G</div></div>
    <div class="stat-tile"><div class="stat-label">QUESTS FAILED</div><div class="stat-val danger">${player.total_failed}</div></div>
    <div class="stat-tile"><div class="stat-label">XP LOST</div><div class="stat-val danger">-${player.total_xp_lost.toLocaleString()}</div></div>
  `;
}

function handlePenalties(penalties) {
  if (!penalties || penalties.length === 0) return;
  window.arcadeSFX.playQuestFail();

  const totalLost = penalties.reduce((sum, p) => sum + p.lost_xp, 0);
  const last = penalties[penalties.length - 1];
  if (last.demoted) {
    showPopup(
      `DEMOTED: ${last.new_tier.toUpperCase()}`,
      `${penalties.length} quest(s) expired! Lost -${totalLost} XP (LV.${last.new_level})`,
      true
    );
  } else if (last.deleveled) {
    showPopup(
      `LEVEL LOST! LV.${last.new_level}`,
      `${last.title} expired! Lost -${totalLost} XP`,
      true
    );
  } else {
    showPopup(
      "QUEST FAILED",
      `${last.title} expired! Lost -${totalLost} XP`,
      true
    );
  }

  const hudRect = hudXpFill.getBoundingClientRect();
  spawnFloatText(hudRect, `-${totalLost} XP`, "loss");
}

function renderTaskCard(task) {
  const isBoss = task.difficulty === 4;
  const isActive = !task.completed && !task.failed;
  const subs = task.subtasks || [];
  const hasSubs = subs.length > 0;
  const doneCount = subs.filter((s) => s.done).length;
  const totalCount = subs.length;

  let hpHtml = "";
  if (isBoss && hasSubs) {
    const segs = Array.from({ length: totalCount }, (_, i) => {
      const filled = i < totalCount - doneCount;
      return `<div class="hp-seg ${filled ? "" : "empty"}"></div>`;
    }).join("");
    hpHtml = `
      <div class="boss-hp-wrap">
        <div class="boss-hp-meta">
          <span>BOSS HP</span>
          <span>${task.hp} / ${task.max_hp}</span>
        </div>
        <div class="boss-hp-track">${segs}</div>
      </div>
    `;
  }

  let subHtml = "";
  if (isBoss && isActive) {
    const rows = subs
      .map(
        (s) => `
        <div class="boss-sub-item ${s.done ? "done" : ""}">
          <span>${escapeHtml(s.title)}</span>
          ${
            s.done
              ? `<span>KO</span>`
              : `<button type="button" class="btn-hit" onclick="hitSubtask(${s.id}, ${task.id}, this)">HIT</button>`
          }
        </div>
      `
      )
      .join("");
    subHtml = `
      <div class="boss-sub-list">${rows}</div>
      <form class="inline-sub-form" onsubmit="return addBossSubInline(event, ${task.id})">
        <input type="text" maxlength="80" placeholder="+ Add weak point..." required />
        <button type="submit" class="btn-chip-add">+</button>
      </form>
    `;
  }

  let countdownHtml = "";
  if (isActive && task.due_at) {
    const left = task.due_at - nowUnixSec();
    const cls = left <= 300 ? "urgent" : left <= 1800 ? "warn" : "";
    countdownHtml = `<span class="tag-pill countdown-badge ${cls}" data-due-at="${task.due_at}">${formatCountdown(left)}</span>`;
  }

  const rewardTag = task.failed
    ? `<span class="tag-pill tag-fail">FAILED -${task.penalty_xp} XP</span>`
    : `<span class="tag-pill tag-reward">+${task.dynamic_score} PTS / +${task.dynamic_gold} G${task.completed ? "" : ` / +${task.dynamic_xp} XP`}</span>`;

  const actionBtn =
    isActive && (!isBoss || !hasSubs)
      ? `<button type="button" class="btn-complete" onclick="completeTask(${task.id}, this)">${isBoss ? "SLAY" : "CLEAR"}</button>`
      : "";

  return `
    <li class="task-item ${isBoss ? "boss-card" : ""} ${task.completed ? "completed" : ""} ${task.failed ? "failed" : ""}" data-task-id="${task.id}">
      <div class="task-top-row">
        <div class="task-info">
          <div class="task-title">${escapeHtml(task.title)}</div>
          <div class="task-tags">
            <span class="tag-pill tag-diff-${task.difficulty}">${DIFF_LABELS[task.difficulty]} (${DIFF_MULTIPLIERS[task.difficulty]}x)</span>
            ${rewardTag}
            ${countdownHtml}
          </div>
        </div>
        <div class="task-actions">
          ${actionBtn}
          <button type="button" class="btn-delete" onclick="deleteTask(${task.id})" aria-label="Delete">X</button>
        </div>
      </div>
      ${hpHtml}
      ${subHtml}
    </li>
  `;
}

function renderState(data) {
  const { player, tasks, shop } = data;
  currentLevel = player.level;
  currentStreakMultiplier = player.streak_multiplier || 1.0;

  document.documentElement.setAttribute("data-theme", player.active_theme || "default");

  if (!player.name) {
    nameModal.classList.remove("hidden");
    playerNameInput.focus();
    if (!modalSoundPlayed) {
      modalSoundPlayed = true;
      window.arcadeSFX.playHadesPopup();
    }
  } else {
    nameModal.classList.add("hidden");
  }

  hudName.textContent = player.name || "HERO";
  hudTier.textContent = player.tier;
  hudLevel.textContent = `LV. ${player.level}`;
  hudXpText.textContent = `${player.xp} / ${player.xp_needed} XP`;
  hudScore.textContent = player.total_score.toLocaleString();
  hudGold.textContent = `${player.gold.toLocaleString()} G`;
  hudStreak.textContent = `STREAK: ${currentStreakMultiplier.toFixed(1)}x`;
  hudElixirPill.classList.toggle("hidden", !player.elixir_active);

  if (player.shield_pending > 0) {
    hudStreakStatus.textContent = "Shield saving streak!";
  } else if (player.completed_today) {
    hudStreakStatus.textContent = "Streak active today!";
  } else {
    hudStreakStatus.textContent = "Clear 1 quest to boost";
  }

  const pct = Math.min(100, Math.round((player.xp / player.xp_needed) * 100));
  hudXpFill.style.width = `${pct}%`;

  updateRewardPreview();
  renderArmory(player, shop || []);
  renderStats(player);

  const activeCount = tasks.filter((t) => !t.completed && !t.failed).length;
  questCount.textContent = `${activeCount} ACTIVE`;
  taskList.innerHTML = tasks.map(renderTaskCard).join("");

  if (data.penalties && data.penalties.length > 0) {
    handlePenalties(data.penalties);
  }
}

function fetchState() {
  const db = loadDb();
  const penalties = processOverdueTasks(db);
  if (penalties.length > 0) saveDb(db);
  renderState(buildState(db, penalties));
}

// Live 1-second countdown updater
setInterval(() => {
  const badges = document.querySelectorAll("[data-due-at]");
  let expiredFound = false;
  const nowSec = nowUnixSec();
  badges.forEach((badge) => {
    const dueAt = Number(badge.dataset.dueAt);
    const left = dueAt - nowSec;
    badge.textContent = formatCountdown(left);
    badge.classList.toggle("urgent", left <= 300);
    badge.classList.toggle("warn", left > 300 && left <= 1800);
    if (left <= 0) expiredFound = true;
  });
  if (expiredFound) fetchState();
}, 1000);

// Catch overdue timers & midnight streak rollover when reopening the PWA
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) fetchState();
});

// Events
sfxToggle.addEventListener("click", () => {
  const muted = window.arcadeSFX.toggleMute();
  syncSfxButton();
  if (!muted) window.arcadeSFX.playHadesPopup();
});

openArmoryBtn.addEventListener("click", () => {
  armoryModal.classList.remove("hidden");
  window.arcadeSFX.playHadesPopup();
});
closeArmoryBtn.addEventListener("click", () => armoryModal.classList.add("hidden"));

openStatsBtn.addEventListener("click", () => {
  statsModal.classList.remove("hidden");
  window.arcadeSFX.playHadesPopup();
});
closeStatsBtn.addEventListener("click", () => statsModal.classList.add("hidden"));

document.addEventListener(
  "pointerdown",
  () => window.arcadeSFX.ensureContext(),
  { once: true }
);

nameForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const name = playerNameInput.value.trim().slice(0, 24);
  if (!name) return;
  window.arcadeSFX.playStartQuest();
  const db = loadDb();
  db.player.name = name;
  saveDb(db);
  renderState(buildState(db));
  showPopup("HERO REGISTERED", `Welcome, ${name}. Your climb begins!`);
});

diffButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    diffButtons.forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    selectedDifficulty = Number(btn.dataset.diff);
    bossBuilder.classList.toggle("hidden", selectedDifficulty !== 4);
    window.arcadeSFX.playMinecraftEat({ bites: 2, baseFreq: 950 + selectedDifficulty * 140 });
    updateRewardPreview();
  });
});

bossSubAddBtn.addEventListener("click", addPendingSub);
bossSubInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    addPendingSub();
  }
});

timerButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    timerButtons.forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    selectedTimerMode = btn.dataset.mins;
    customMinsInput.classList.toggle("hidden", selectedTimerMode !== "custom");
    if (selectedTimerMode === "custom") customMinsInput.focus();
    updateRewardPreview();
  });
});
customMinsInput.addEventListener("input", updateRewardPreview);

taskForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const title = taskTitleInput.value.trim().slice(0, 120);
  if (!title) return;

  window.arcadeSFX.playMinecraftEat({ bites: 3, baseFreq: 1120 });

  const db = loadDb();
  const mins = getSelectedMinutes();
  const nowTs = nowUnixSec();
  const cleanSubs =
    selectedDifficulty === 4
      ? pendingBossSubs.map((s) => s.trim().slice(0, 80)).filter(Boolean).slice(0, 20)
      : [];
  const maxHp = cleanSubs.length > 0 ? cleanSubs.length * 100 : 100;
  const taskId = db.nextTaskId++;

  db.tasks.push({
    id: taskId,
    title,
    difficulty: selectedDifficulty,
    completed: 0,
    failed: 0,
    earned_score: 0,
    earned_gold: 0,
    lost_xp: 0,
    due_at: mins ? nowTs + mins * 60 : null,
    max_hp: maxHp,
    hp: maxHp,
    created_at: nowTs,
  });

  for (const subTitle of cleanSubs) {
    db.subtasks.push({
      id: db.nextSubId++,
      task_id: taskId,
      title: subTitle,
      done: 0,
    });
  }

  saveDb(db);
  taskTitleInput.value = "";
  pendingBossSubs = [];
  renderBossChips();
  renderState(buildState(db));
});

function announceReward(r, rect) {
  spawnFloatText(rect, `+${r.score_gained} PTS`, "pts", -8);
  spawnFloatText(rect, `+${r.xp_gained} XP`, "xp", -26);
  spawnFloatText(rect, `+${r.gold_gained} G`, "gold", -44);

  hudXpFill.classList.remove("xp-pulse");
  void hudXpFill.offsetWidth;
  hudXpFill.classList.add("xp-pulse");

  if (r.is_boss) {
    window.arcadeSFX.playBossSlay();
    if (r.chest) window.arcadeSFX.playLootChest();
  } else if (r.tiered_up) {
    window.arcadeSFX.playTierUp();
  } else if (r.leveled_up) {
    window.arcadeSFX.playHadesPopup();
  } else {
    window.arcadeSFX.playQuestClear();
    if (r.chest) window.arcadeSFX.playLootChest();
  }

  const extras = [];
  if (r.chest) extras.push(`${r.chest.label} +${r.chest.bonus_gold}G`);
  if (r.elixir_used) extras.push("2x XP ELIXIR");
  if (r.shields_used > 0) extras.push("SHIELD SAVED STREAK");
  if (r.streak_increased) extras.push(`${r.streak_multiplier.toFixed(1)}x STREAK`);
  const extraStr = extras.length ? ` | ${extras.join(" | ")}` : "";

  if (r.tiered_up) {
    showPopup(`RANK ASCENDED: ${r.new_tier.toUpperCase()}`, `LV.${r.new_level} | +${r.score_gained} PTS | +${r.gold_gained} G${extraStr}`);
  } else if (r.is_boss) {
    showPopup("BOSS VANQUISHED!", `+${r.score_gained} PTS | +${r.xp_gained} XP | +${r.gold_gained} G${extraStr}`);
  } else if (r.leveled_up) {
    showPopup(`LEVEL UP! LV.${r.new_level}`, `+${r.xp_gained} XP | +${r.gold_gained} G${extraStr}`);
  } else {
    showPopup("QUEST CLEARED", `+${r.score_gained} PTS | +${r.xp_gained} XP | +${r.gold_gained} G${extraStr}`);
  }
}

window.hitSubtask = function (subtaskId, taskId, btnEl) {
  const rect = btnEl.getBoundingClientRect();
  const db = loadDb();
  const penalties = processOverdueTasks(db);

  const sub = db.subtasks.find((s) => s.id === subtaskId);
  if (!sub) return;
  const task = db.tasks.find((t) => t.id === sub.task_id);
  if (!task) return;
  if (task.failed) {
    saveDb(db);
    renderState(buildState(db, penalties));
    return;
  }
  if (task.completed || sub.done) return;

  sub.done = 1;
  const remaining = db.subtasks.filter((s) => s.task_id === task.id && !s.done).length;

  const p = db.player;
  const levelScale = 1.0 + (p.level - 1) * 0.15;
  const hitXp = Math.round(10 * levelScale);
  const hitGold = Math.round(8 * levelScale);
  const oldLevel = p.level;
  const oldTier = getTier(oldLevel);
  const { newLevel, newXp } = applyXpGain(oldLevel, p.xp, hitXp);
  const newTier = getTier(newLevel);

  p.level = newLevel;
  p.xp = newXp;
  p.gold += hitGold;
  p.total_gold_earned += hitGold;
  task.hp = remaining * 100;

  let reward = null;
  if (remaining === 0) {
    reward = finishTaskReward(db, task);
  }

  saveDb(db);
  const data = buildState(db, penalties);
  renderState(data);

  triggerShake(taskId);
  spawnFloatText(rect, "-100 DMG!", "dmg", -6);
  if (!reward) {
    window.arcadeSFX.playSwordHit();
    spawnFloatText(rect, `+${hitXp} XP / +${hitGold} G`, "gold", -28);
    if (newTier !== oldTier) {
      window.arcadeSFX.playTierUp();
      showPopup(`RANK ASCENDED: ${newTier.toUpperCase()}`, `Reached LV.${newLevel} from Boss chip damage!`);
    } else if (newLevel > oldLevel) {
      window.arcadeSFX.playHadesPopup();
      showPopup(`LEVEL UP! LV.${newLevel}`, `+${hitXp} XP strike!`);
    }
  } else {
    announceReward(reward, rect);
  }
};

window.addBossSubInline = function (e, taskId) {
  e.preventDefault();
  const input = e.target.querySelector("input");
  const title = input.value.trim().slice(0, 80);
  if (!title) return false;

  const db = loadDb();
  const penalties = processOverdueTasks(db);
  const task = db.tasks.find((t) => t.id === taskId);
  if (!task) return false;
  if (task.failed || task.completed) {
    if (penalties.length > 0) saveDb(db);
    renderState(buildState(db, penalties));
    return false;
  }

  const existing = db.subtasks.filter((s) => s.task_id === taskId);
  if (existing.length >= 20) return false;

  window.arcadeSFX.playMinecraftEat({ bites: 1, baseFreq: 1350 });
  db.subtasks.push({ id: db.nextSubId++, task_id: taskId, title, done: 0 });
  const newCount = existing.length + 1;
  const remaining = db.subtasks.filter((s) => s.task_id === taskId && !s.done).length;
  task.max_hp = newCount * 100;
  task.hp = remaining * 100;

  saveDb(db);
  renderState(buildState(db, penalties));
  return false;
};

window.completeTask = function (id, btnEl) {
  const rect = btnEl.getBoundingClientRect();
  const db = loadDb();
  const penalties = processOverdueTasks(db);
  const task = db.tasks.find((t) => t.id === id);
  if (!task) return;
  if (task.failed) {
    saveDb(db);
    renderState(buildState(db, penalties));
    return;
  }
  if (task.completed) return;

  const undone = db.subtasks.filter((s) => s.task_id === id && !s.done).length;
  if (undone > 0) return;

  const reward = finishTaskReward(db, task);
  saveDb(db);
  renderState(buildState(db, penalties));
  announceReward(reward, rect);
};

window.deleteTask = function (id) {
  window.arcadeSFX.playDelete();
  const db = loadDb();
  db.subtasks = db.subtasks.filter((s) => s.task_id !== id);
  db.tasks = db.tasks.filter((t) => t.id !== id);
  saveDb(db);
  renderState(buildState(db));
};

window.buyItem = function (itemId) {
  const item = SHOP_BY_ID[itemId];
  if (!item) return;
  const db = loadDb();
  const p = db.player;
  if (p.gold < item.cost) return;

  if (item.kind === "theme") {
    if (p.unlocked_themes.includes(item.theme_key)) return;
    p.gold -= item.cost;
    p.unlocked_themes.push(item.theme_key);
    p.active_theme = item.theme_key;
  } else if (item.id === "streak_shield") {
    p.gold -= item.cost;
    p.streak_shields += 1;
  } else if (item.id === "xp_elixir") {
    p.gold -= item.cost;
    p.xp_elixirs += 1;
  }

  saveDb(db);
  window.arcadeSFX.playCoinBuy();
  renderState(buildState(db));
  showPopup("ARMORY PURCHASE", `Acquired ${item.name}!`);
};

btnDrinkElixir.addEventListener("click", () => {
  const db = loadDb();
  const p = db.player;
  if (p.elixir_active || p.xp_elixirs <= 0) return;
  p.xp_elixirs -= 1;
  p.elixir_active = 1;
  saveDb(db);
  window.arcadeSFX.playElixirDrink();
  renderState(buildState(db));
  showPopup("ELIXIR ARMED", "Your next quest clear grants 2x XP!");
});

window.equipTheme = function (themeKey) {
  const db = loadDb();
  if (!db.player.unlocked_themes.includes(themeKey)) return;
  db.player.active_theme = themeKey;
  saveDb(db);
  window.arcadeSFX.playCoinBuy();
  renderState(buildState(db));
};

// Boot
syncSfxButton();
fetchState();

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
  });
}

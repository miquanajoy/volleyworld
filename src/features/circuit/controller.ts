import * as D from "../../domain/circuit/index";
import { get } from "../../data/teams";
import { seasonTeam } from "../../components/season-match";
import { seasonMatchDetailHtml } from "../../components/season-match-detail";
import { team } from "../../components/team";
import { editFullScore } from "../matches/editor";
import { store } from "../../app/store";
import { renderApplication } from "../../app/ports";
import { $, esc } from "../../shared/dom";
import { toast } from "../../shared/feedback";
import { preserveBracketScroll } from "../../shared/bracket-scroll";
import { accountState } from "../account/model";
import {
  model,
  selected,
  recordOf,
  persist,
  backup,
  clone,
  purgeLegacyData,
  validRecord,
  prefix,
} from "./model";
import { circuitCloud as cloud } from "./cloud";
import * as view from "./views";
import { achievementsHtml } from "./achievements";
export { model, selected };
export { cloud };
const render = () => renderApplication();
const locked = () =>
  !selected()?.snapshot ||
  selected()?.status === "completed" ||
  selected()?.phase === "conflict" ||
  accountState.resetPending;
function run(action: () => unknown) {
  try {
    return action();
  } catch (e) {
    toast(e instanceof Error ? e.message : "Chưa thực hiện được.");
  }
}
function mutate(action: (s: D.CircuitSeason) => void) {
  const row = selected();
  if (!row?.snapshot || locked())
    throw Error("Mùa chỉ xem hoặc cần giải quyết xung đột.");
  const s = clone(row.snapshot);
  D.enablePromotion(s);
  D.upgradePhaseTwo(s);
  action(s);
  if (!D.validCircuit(s))
    throw Error("Tiến trình không hợp lệ; bản lưu trước được giữ.");
  backup(row.snapshot);
  const previousRecord = { ...row };
  Object.assign(row, recordOf(s, row.revision), { dirty: true });
  if (!persist()) {
    Object.assign(row, previousRecord);
    throw Error("Chưa lưu được thiết bị. Hãy xuất tiến trình.");
  }
  cloud.queue(row);
  render();
}
export function enter() {
  model.selected = null;
  model.setup = null;
  model.section = "journey";
  render();
}
export async function open(id: string) {
  await cloud.load(id);
  const row = model.records.find((r) => r.season_id === id);
  if (!row?.snapshot) return;
  model.selected = id;
  model.setup = null;
  model.stage = Math.min(row.snapshot.stage, D.lastStage(row.snapshot));
  model.section = row.status === "completed" ? "journey" : "matches";
  model.group = null;
  syncRound();
  render();
}
export function create() {
  const active = model.records.find((r) => r.status === "active");
  if (active) {
    void open(active.season_id);
    return;
  }
  const last = model.records.at(-1);
  if (last?.status === "completed") {
    void nextSeason(last.season_id);
    return;
  }
  model.setup = {
    selection: D.defaultSelection(),
    parent: null,
    region: "CEV",
    tier: "upper",
    scope: model.scope,
    token: model.token,
  };
  render();
}
export async function nextSeason(id: string) {
  await cloud.load(id);
  const previous = model.records.find((r) => r.season_id === id)?.snapshot;
  if (!previous || !D.complete(previous)) return;
  const existing = model.records.find(
    (r) => r.snapshot?.previousSeasonId === id,
  );
  if (existing) {
    await open(existing.season_id);
    return;
  }
  model.setup = {
    selection: D.inheritedSelection(previous),
    parent: id,
    region: "CEV",
    tier: "lower",
    scope: model.scope,
    token: model.token,
  };
  render();
}
const draft = () =>
  model.setup?.scope === model.scope && model.setup.token === model.token
    ? model.setup
    : null;
export function start() {
  run(() => {
    const d = draft();
    if (!d) return;
    const previous = d.parent
      ? model.records.find((r) => r.season_id === d.parent)?.snapshot
      : undefined;
    if (d.parent && !previous) throw Error("Không tìm thấy mùa trước.");
    const s = D.freshCircuit(
        previous ? previous.seasonNumber + 1 : 1,
        d.selection,
        previous,
      ),
      row = recordOf(s);
    row.dirty = true;
    model.records.push(row);
    if (!persist()) {
      model.records.pop();
      throw Error("Chưa lưu được mùa mới.");
    }
    model.selected = s.seasonId;
    model.setup = null;
    model.stage = 0;
    model.round = 0;
    model.section = "journey";
    cloud.queue(row);
    render();
  });
}
function syncRound() {
  const s = selected()?.snapshot;
  if (!s) return;
  let rounds: import("../../domain/types").Match[][] = [];
  if ([0, 2, 4].includes(model.stage)) {
    const p =
      s.regions[model.region].phases[D.phaseIndex(model.stage)]?.[model.tier];
    rounds =
      p?.groups[0]?.rounds.map((_, i) =>
        p.groups.flatMap((g) => g.rounds[i] || []),
      ) || [];
  } else if (model.stage === 3) rounds = s.challenger?.rounds || [];
  else if (model.stage === 6)
    rounds =
      s.world?.groups[0].rounds.map((_, i) =>
        s.world!.groups.flatMap((g) => g.rounds[i] || []),
      ) || [];
  const pending = rounds.findIndex((r) => r.some((m) => !m.sets));
  model.round = Math.max(0, pending < 0 ? rounds.length - 1 : pending);
}
const editable = (id: string) => {
  const s = selected()?.snapshot;
  return (
    !!s &&
    !locked() &&
    model.stage === s.stage &&
    D.batch(s).some((m) => m.id === id)
  );
};
export function simMatch(id: string) {
  run(() => {
    if (!editable(id)) return;
    mutate((s) => {
      const m = D.batch(s).find((m) => m.id === id)!;
      if (!m.sets) {
        importSimulate(m);
        D.advance(s);
      }
    });
  });
}
import { simulate as importSimulate } from "../../domain/match/simulation";
export function edit(id: string) {
  const row = selected(),
    s = row?.snapshot,
    m = s && D.matches(s).find((m) => m.id === id),
    scope = model.scope,
    token = model.token;
  if (!s || !m || !editable(id)) return;
  if ($("playoffMatchDialog").open) $("playoffMatchDialog").close();
  editFullScore({
    match: m,
    current: () =>
      store.tab === "circuit" &&
      model.scope === scope &&
      model.token === token &&
      selected() === row &&
      row?.snapshot === s &&
      editable(id),
    teamMarkup: (id) => seasonTeam(id, D.matches(s)),
    commit: (sets) => mutate((d) => D.recordScore(d, id, sets)),
  });
}
let dialog: null | {
  id: string;
  scope: string;
  token: number;
  snapshot: D.CircuitSeason;
} = null;
export function showMatch(id: string) {
  const s = selected()?.snapshot,
    m = s && D.matches(s).find((m) => m.id === id);
  if (!s || !m) return;
  dialog = { id, scope: model.scope, token: model.token, snapshot: s };
  $("playoffMatchTitle").textContent = "Chi tiết trận · VolleyWorld Tour";
  $("playoffMatchBody").innerHTML = seasonMatchDetailHtml(m, !editable(id), {
    edition: `MÙA ${s.seasonNumber}`,
    label: D.calendar[model.stage][0],
    prefix: "Circuit",
    renderTeam: (id) => seasonTeam(id, D.matches(s)),
    lockMessage: "Kết quả đã chốt hoặc trận chưa đến lịch thi đấu.",
  });
  $("playoffMatchDialog").showModal();
}
function actDialog(editing: boolean) {
  if (
    !dialog ||
    model.scope !== dialog.scope ||
    model.token !== dialog.token ||
    selected()?.snapshot !== dialog.snapshot
  ) {
    $("playoffMatchDialog").close();
    return;
  }
  if (editing) edit(dialog.id);
  else {
    simMatch(dialog.id);
    $("playoffMatchDialog").close();
  }
}
export function showTeam(id: string) {
  const s = selected()?.snapshot;
  if (!s || !get(id)) return;
  const ms = D.matches(s).filter((m) => m.a === id || m.b === id);
  $("teamLeagueTitle").textContent = get(id).name;
  const promotion = D.promotionStatus(s, D.regionOf(id), id);
  const route =
    promotion === "safe"
      ? "✓ Suất Hạng 1 mùa sau · World Cup"
      : promotion === "qualified"
        ? "✓ Suất Hạng 1 mùa sau · Phase 6"
        : promotion === "eliminated"
          ? "× Không giành suất Hạng 1 mùa sau"
          : "Chưa chốt suất Hạng 1 mùa sau";
  $("teamLeagueSummary").innerHTML =
    `<h3>${team(id)}</h3>${s.promotionEnabled ? `<p>${route}</p>` : ""}<p>${ms.filter((m) => m.sets).length} trận đã đấu trong mùa ${s.seasonNumber}</p><div class="table-wrap"><table class="full-standings"><thead><tr><th>Trận</th><th>Đối thủ</th><th>Kết quả</th></tr></thead><tbody>${ms.map((m) => `<tr><td>${esc(m.id)}</td><td>${team(m.a === id ? m.b : m.a)}</td><td>${m.sets ? m.sets.map(([a, b]) => `${a}–${b}`).join(" · ") : "Chưa đấu"}</td></tr>`).join("")}</tbody></table></div>`;
  $("teamLeagueRows").innerHTML = "";
  $("teamLeagueDialog").showModal();
}
export function simRound() {
  run(() => {
    const s = selected()?.snapshot;
    if (!s || model.stage !== s.stage) return;
    mutate((d) =>
      D.simulateBatch(
        d,
        [0, 2, 4, 5, 7].includes(d.stage) ? model.region : undefined,
        [0, 2, 4].includes(d.stage) ? model.tier === "upper" : undefined,
      ),
    );
    syncRound();
    render();
  });
}
type FinishScope = "stage" | "allRegions" | "season";
let pendingFinish: {
  snapshot: D.CircuitSeason;
  token: number;
  scope: FinishScope;
  region: D.CircuitRegion;
  tier: typeof model.tier;
} | null = null;

function requestFinish(scope: FinishScope) {
  const snapshot = selected()?.snapshot;
  const modal = $("finishSeasonDialog");
  if (!snapshot || locked() || model.stage !== snapshot.stage || modal.open)
    return;
  const { region, tier, token } = model;
  pendingFinish = { snapshot, token, scope, region, tier };
  const regional = [0, 2, 4, 5, 7].includes(snapshot.stage);
  const ranked = [0, 2, 4].includes(snapshot.stage);
  if (scope === "allRegions" && (!regional || D.stageDone(snapshot))) {
    pendingFinish = null;
    return;
  }
  const label =
    scope === "allRegions"
      ? ranked
        ? "cả 4 khu vực, Hạng 1 và Hạng 2"
        : "cả 4 khu vực"
      : regional
        ? D.regionNames[region] +
          (ranked ? (tier === "upper" ? " · Hạng 1" : " · Hạng 2") : "")
        : D.calendar[snapshot.stage][0];
  $("finishSeasonTitle").textContent =
    scope === "season"
      ? "Mô phỏng hết mùa?"
      : scope === "allRegions"
        ? "Mô phỏng toàn chặng?"
        : "Mô phỏng hết chặng?";
  $("finishSeasonDescription").textContent =
    scope === "season"
      ? "VolleyWorld sẽ mô phỏng toàn bộ các trận còn lại và hoàn tất mùa giải này."
      : `VolleyWorld sẽ mô phỏng các trận còn lại của chặng hiện tại · ${label}.`;
  modal.showModal();
}
export function finishStage() {
  requestFinish("stage");
}
function finishAllRegions() {
  requestFinish("allRegions");
}
export function finish() {
  requestFinish("season");
}
function confirmFinish() {
  const modal = $("finishSeasonDialog");
  if (!modal.open) return;
  modal.close();
  const pending = pendingFinish;
  pendingFinish = null;
  if (
    !pending ||
    locked() ||
    pending.token !== model.token ||
    pending.snapshot !== selected()?.snapshot ||
    model.stage !== pending.snapshot.stage
  )
    return;
  run(() => {
    if (pending.scope === "stage") {
      mutate((s) =>
        D.finishStage(
          s,
          [0, 2, 4, 5, 7].includes(s.stage) ? pending.region : undefined,
          [0, 2, 4].includes(s.stage) ? pending.tier === "upper" : undefined,
        ),
      );
      syncRound();
    } else if (pending.scope === "allRegions") {
      mutate(D.finishStage);
      syncRound();
    } else {
      mutate(D.finishSeason);
      model.stage = D.lastStage(selected()!.snapshot!);
      model.section = "journey";
    }
    render();
  });
}
export function next() {
  run(() => {
    mutate(D.nextStage);
    model.stage = Math.min(
      selected()!.snapshot!.stage,
      D.lastStage(selected()!.snapshot!),
    );
    model.group = null;
    model.section = D.complete(selected()!.snapshot!) ? "journey" : "matches";
    syncRound();
    render();
  });
}
export function viewStage(value: string) {
  const n = Number(value),
    s = selected()?.snapshot;
  if (
    !s ||
    !Number.isInteger(n) ||
    n < 0 ||
    n > D.lastStage(s) ||
    (n > s.stage && !D.internationalStage(n) && n !== 7)
  )
    return;
  model.stage = n;
  model.group = null;
  model.section = "matches";
  syncRound();
  render();
}
export async function achievements() {
  model.setup = null;
  model.section = "achievements";
  render();
  for (const row of model.records) {
    if (!row.snapshot) await cloud.load(row.season_id);
  }
  render();
}
export async function exportSeasons(one = false) {
  const scope = model.scope;
  const rows = one
    ? [selected()].filter((r): r is NonNullable<typeof r> => !!r)
    : [...model.records];
  for (const row of rows) if (!row.snapshot) await cloud.load(row.season_id);
  if (scope !== model.scope) return;
  const url = URL.createObjectURL(
    new Blob(
      [
        JSON.stringify(
          { format: "volleyworld-circuit-v2", records: rows },
          null,
          2,
        ),
      ],
      { type: "application/json" },
    ),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "volleyworld-circuit.json";
  a.click();
  URL.revokeObjectURL(url);
}
function importSeasons() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".json";
  input.addEventListener("change", async () => {
    const scope = model.scope,
      token = model.token;
    try {
      const data = JSON.parse(await input.files![0].text()) as {
        format: string;
        records: unknown[];
      };
      if (scope !== model.scope || token !== model.token) return;
      if (
        data.format !== "volleyworld-circuit-v2" ||
        !Array.isArray(data.records) ||
        !data.records.every(validRecord)
      )
        throw Error("Bản nhập không đúng thể thức mùa mới.");
      const rows = data.records;
      if (rows.some((r) => !r.snapshot))
        throw Error("Bản nhập thiếu dữ liệu mùa giải.");
      const additions = rows.filter(
        (row) => !model.records.some((r) => r.season_id === row.season_id),
      );
      if (
        new Set(additions.map((r) => r.season_id)).size !== additions.length ||
        new Set(additions.map((r) => r.season_number)).size !==
          additions.length ||
        additions.some((row) =>
          model.records.some((r) => r.season_number === row.season_number),
        )
      )
        throw Error("Trùng số mùa trong bản nhập.");
      const before = [...model.records];
      model.records.push(
        ...additions.map((row) => ({
          ...row,
          ...recordOf(row.snapshot!, 0),
          dirty: true,
        })),
      );
      if (!persist()) {
        model.records = before;
        throw Error("Chưa lưu được bản nhập.");
      }
      for (const row of model.records.filter((r) => r.dirty)) cloud.queue(row);
      render();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Không nhập được dữ liệu.");
    }
  });
  input.click();
}
export function restore() {
  run(() => {
    const raw = localStorage.getItem(model.scope + "-backup");
    if (!raw) return;
    const s: unknown = JSON.parse(raw);
    if (!D.validCircuit(s) || s.seasonId !== model.selected || locked())
      throw Error("Bản khôi phục không hợp lệ.");
    mutate((current) => Object.assign(current, clone(s)));
  });
}
const historyLoads = new Set<string>();
let historyLoading = 0;
function hydrateHistory() {
  if (model.selected || model.setup || historyLoading >= 4) return;
  for (const row of model.records) {
    const key = `${model.scope}:${model.token}:${row.season_id}`;
    if (row.status !== "completed" || row.snapshot || historyLoads.has(key))
      continue;
    if (historyLoading >= 4) break;
    historyLoads.add(key);
    historyLoading++;
    void cloud
      .load(row.season_id)
      .catch((error) =>
        toast(
          error instanceof Error ? error.message : "Chưa tải được huy chương.",
        ),
      )
      .finally(() => {
        historyLoading--;
        render();
      });
  }
}
export function renderCircuit() {
  store.tab = "circuit";
  cloud.initialize();
  hydrateHistory();
  if (model.setup && !draft()) model.setup = null;
  for (const id of ["homeHero", "stats", "nav", "seasonBar"]) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }
  $("saved").textContent = model.records.some((r) => r.phase === "conflict")
    ? "⚠ Có xung đột dữ liệu"
    : model.records.some((r) => r.dirty)
      ? "● Đã giữ trên thiết bị"
      : "● Đã lưu";
  preserveBracketScroll(
    $("content"),
    `circuit:${model.scope}:${model.selected}:${model.region}:${model.tier}:${model.stage}`,
    () => {
      $("content").innerHTML =
        `${model.error ? `<p class="notice">${esc(model.error)} <button data-action="Circuit.sync">Thử lại</button></p>` : ""}${selected()?.phase === "conflict" ? '<div class="notice">Có tiến trình khác trên thiết bị khác. <button data-action="Circuit.remote">Dùng bản online</button><button data-action="Circuit.local">Giữ bản thiết bị</button></div>' : ""}${model.section === "achievements" ? achievementsHtml(model.records) : draft() ? view.setupHtml() : selected()?.snapshot ? view.seasonHtml(selected()!.snapshot!, locked()) : selected() ? '<section class="panel">Đang tải mùa giải…</section>' : view.libraryHtml(model.records)}`;
    },
  );
}
let resetRequest: { scope: string; token: number } | null = null;
let resetBusy = false;

function requestReset() {
  const modal = $("resetSeasonDialog");
  if (modal.open || resetBusy || accountState.resetPending) return;
  const { scope, token } = model;
  resetRequest = { scope, token };
  $("resetSeasonDescription").textContent =
    scope === prefix + "-guest"
      ? "Toàn bộ mùa giải và thành tích chơi khách trên trình duyệt này sẽ bị xóa vĩnh viễn."
      : "Toàn bộ mùa giải và thành tích của tài khoản hiện tại sẽ bị xóa vĩnh viễn.";
  modal.showModal();
}

async function confirmReset() {
  const modal = $("resetSeasonDialog");
  if (!modal.open || resetBusy) return;
  const request = resetRequest;
  resetRequest = null;
  if (
    !request ||
    request.scope !== model.scope ||
    request.token !== model.token ||
    accountState.resetPending
  ) {
    modal.close();
    return;
  }
  resetBusy = true;
  const button = $("confirmSeasonReset");
  const cancel = $("cancelSeasonReset");
  button.disabled = cancel.disabled = true;
  button.textContent = "Đang xóa…";
  try {
    if (await cloud.resetAll()) {
      localStorage.removeItem(request.scope + "-backup");
      model.selected = null;
      model.section = "journey";
      model.setup = null;
      render();
      toast("Đã xóa chuỗi mùa. Bạn có thể bắt đầu mùa mới.");
    }
  } finally {
    resetBusy = false;
    button.disabled = cancel.disabled = false;
    button.textContent = "Xóa và bắt đầu lại";
    modal.close();
  }
}

export function initializeCircuit() {
  $("resetSeasonDialog").addEventListener("cancel", (event) => {
    if (resetBusy) event.preventDefault();
  });
  document
    .querySelectorAll<HTMLElement>("footer [data-action]")
    .forEach((el) => {
      const action = el.dataset.action;
      el.dataset.action =
        action === "exportSave"
          ? "Circuit.export"
          : action === "Tour.import"
            ? "Circuit.import"
            : action === "Tour.create"
              ? "Circuit.create"
              : action;
    });
  const edition = document.querySelector("header .edition");
  if (edition) edition.textContent = "BỐN KHU VỰC · MỘT HÀNH TRÌNH";

  const brand = document.querySelector<HTMLElement>(".brand");
  if (brand) brand.dataset.action = "Circuit.enter";
  purgeLegacyData();
  cloud.initialize();
}
const arg = (e: HTMLElement) => e.dataset.arg || "";
const update = (fn: () => void) => {
  fn();
  render();
};
export const actions: Record<string, (e: HTMLElement) => unknown> = {
  "Circuit.enter": enter,
  "Circuit.create": create,
  "Circuit.start": start,
  "Circuit.open": (e) => open(arg(e)),
  "Circuit.nextSeason": (e) => nextSeason(arg(e)),
  "Circuit.cancelSetup": () =>
    update(() => {
      model.setup = null;
    }),
  "Circuit.setupRegion": (e) =>
    update(() => {
      const d = draft(),
        r = arg(e) as D.CircuitRegion;
      if (d && D.regions.includes(r)) d.region = r;
    }),
  "Circuit.setupTier": (e) =>
    update(() => {
      const d = draft();
      if (d && (arg(e) === "upper" || arg(e) === "lower"))
        d.tier = arg(e) as "upper" | "lower";
    }),
  "Circuit.toggle": (e) =>
    update(() => {
      const d = draft(),
        id = arg(e);
      if (!d || !get(id) || (d.tier === "upper" && d.parent)) return;
      const z = d.selection[d.region];
      if (
        !D.pool(d.region).includes(id) ||
        z[d.tier === "upper" ? "lower" : "upper"].includes(id)
      )
        return;
      if (
        !z[d.tier].includes(id) &&
        z[d.tier].length >= (d.tier === "upper" ? 16 : 8)
      )
        return;
      z[d.tier] = z[d.tier].includes(id)
        ? z[d.tier].filter((x) => x !== id)
        : [...z[d.tier], id];
    }),
  "Circuit.resetSelection": () =>
    update(() => {
      const d = draft();
      if (d)
        d.selection = d.parent
          ? D.inheritedSelection(
              model.records.find((r) => r.season_id === d.parent)!.snapshot!,
            )
          : D.defaultSelection();
    }),
  "Circuit.section": (e) =>
    update(() => {
      const key = arg(e);
      if (
        [
          "journey",
          "matches",
          "table",
          "playoff",
          "points",
          "qualifiers",
          "teams",
          "rules",
        ].includes(key)
      )
        model.section = key;
    }),
  "Circuit.viewStage": (e) => viewStage(arg(e)),
  "Circuit.region": (e) =>
    update(() => {
      const r = arg(e) as D.CircuitRegion;
      if (D.regions.includes(r)) {
        model.region = r;
        model.group = null;
        syncRound();
      }
    }),
  "Circuit.tier": (e) =>
    update(() => {
      if (["upper", "lower"].includes(arg(e))) {
        model.tier = arg(e) as "upper" | "lower";
        model.group = null;
        syncRound();
      }
    }),
  "Circuit.round": (e) =>
    update(() => {
      const n = Number(arg(e));
      if (Number.isInteger(n) && n >= 0 && n < 7) model.round = n;
    }),
  "Circuit.group": (e) =>
    update(() => {
      const n = Number(arg(e));
      if (arg(e) === "all") model.group = null;
      else if (Number.isInteger(n) && n >= 0 && n < 8) model.group = n;
    }),
  "Circuit.stage": (e) =>
    run(() =>
      mutate((s) => {
        const key = arg(e);
        if (!["r16", "qf", "sf", "bronze", "final"].includes(key))
          throw Error("Vòng chưa mở.");
        const b =
          s.stage === 3
            ? s.challenger?.bracket
            : s.stage === 6
              ? s.world?.bracket
              : null;
        const row = b?.[key as keyof NonNullable<typeof b>] || [];
        const available = D.batch(s);
        if (
          !row.length ||
          row.some((m) => !available.some((a) => a.id === m.id))
        )
          throw Error("Hoàn tất vòng trước trước khi tiếp tục.");
        row.filter((m) => !m.sets).forEach(importSimulate);
        D.advance(s);
      }),
    ),
  "Circuit.simRound": simRound,
  "Circuit.finishStage": finishStage,
  "Circuit.finishAllRegions": finishAllRegions,
  "Circuit.finish": finish,
  "Circuit.confirmFinish": confirmFinish,
  "Circuit.next": next,
  "Circuit.match": (e) => showMatch(arg(e)),
  "Circuit.simMatch": (e) => simMatch(arg(e)),
  "Circuit.edit": (e) => edit(arg(e)),
  "Circuit.dialogSim": () => actDialog(false),
  "Circuit.dialogEdit": () => actDialog(true),
  "Circuit.team": (e) => showTeam(arg(e)),
  "Circuit.achievements": achievements,
  "Circuit.achievementCompetition": (e) =>
    update(() => {
      if (["all", "league", "first", "challenger", "world"].includes(arg(e))) {
        model.achievement = arg(e);
        model.achievementTeam = null;
      }
    }),
  "Circuit.achievementRegion": (e) =>
    update(() => {
      model.achievementRegion = arg(e);
      model.achievementTeam = null;
    }),
  "Circuit.teamHistory": (e) =>
    update(() => {
      model.achievementTeam = arg(e);
    }),
  "Circuit.export": () => exportSeasons(),
  "Circuit.exportOne": () => exportSeasons(true),
  "Circuit.import": importSeasons,
  "Circuit.restore": restore,
  "Circuit.sync": () => cloud.reload(),
  "Circuit.remote": () => cloud.resolve(true),
  "Circuit.local": () => cloud.resolve(false),
  "Circuit.requestReset": requestReset,
  "Circuit.confirmReset": confirmReset,
};
export const storagePrefix = prefix;

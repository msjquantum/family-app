/**
 * Interactive Pan & Zoom Multi-Generational Family Tree Renderer.
 */
window.FamilyTreeView = (() => {
  const CARD_W = 196;
  const CARD_H = 92;
  const COUPLE_GAP = 22;
  const UNIT_GAP = 46;
  const GEN_GAP = 148;
  const PAD = 80;

  let viewportEl, stageEl, linksEl, nodesEl, emptyEl;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let positions = new Map();
  let bounds = { width: 800, height: 600 };
  let onSelectCallback = null;

  // Pan & pinch state
  let isDragging = false;
  let dragMoved = false;
  let startX = 0;
  let startY = 0;
  let pinchDist = 0;

  function init(onSelect) {
    onSelectCallback = onSelect;
    viewportEl = document.getElementById("tree-viewport");
    stageEl = document.getElementById("tree-stage");
    linksEl = document.getElementById("tree-links");
    nodesEl = document.getElementById("tree-nodes");
    emptyEl = document.getElementById("tree-empty");

    bindControls();
  }

  function applyTransform() {
    stageEl.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
  }

  function bindControls() {
    // Mouse pan
    viewportEl.addEventListener("mousedown", (e) => {
      if (e.target.closest(".tree-controls") || e.target.closest(".fab")) return;
      isDragging = true;
      dragMoved = false;
      startX = e.clientX - tx;
      startY = e.clientY - ty;
      viewportEl.classList.add("dragging");
    });

    window.addEventListener("mousemove", (e) => {
      if (!isDragging) return;
      const nx = e.clientX - startX;
      const ny = e.clientY - startY;
      if (Math.abs(nx - tx) > 3 || Math.abs(ny - ty) > 3) dragMoved = true;
      tx = nx;
      ty = ny;
      applyTransform();
    });

    window.addEventListener("mouseup", () => {
      isDragging = false;
      viewportEl.classList.remove("dragging");
    });

    // Wheel zoom around pointer
    viewportEl.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = viewportEl.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        zoomAt(mx, my, factor);
      },
      { passive: false }
    );

    // Touch pan & pinch zoom
    viewportEl.addEventListener(
      "touchstart",
      (e) => {
        if (e.target.closest(".tree-controls") || e.target.closest(".fab")) return;
        if (e.touches.length === 1) {
          isDragging = true;
          dragMoved = false;
          startX = e.touches[0].clientX - tx;
          startY = e.touches[0].clientY - ty;
        } else if (e.touches.length === 2) {
          isDragging = false;
          pinchDist = getTouchDist(e.touches);
        }
      },
      { passive: true }
    );

    viewportEl.addEventListener(
      "touchmove",
      (e) => {
        if (e.touches.length === 1 && isDragging) {
          const nx = e.touches[0].clientX - startX;
          const ny = e.touches[0].clientY - startY;
          if (Math.abs(nx - tx) > 4 || Math.abs(ny - ty) > 4) dragMoved = true;
          tx = nx;
          ty = ny;
          applyTransform();
        } else if (e.touches.length === 2 && pinchDist > 0) {
          e.preventDefault();
          const newDist = getTouchDist(e.touches);
          const factor = newDist / pinchDist;
          pinchDist = newDist;
          const rect = viewportEl.getBoundingClientRect();
          const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
          const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - rect.top;
          zoomAt(cx, cy, factor);
        }
      },
      { passive: false }
    );

    viewportEl.addEventListener("touchend", () => {
      isDragging = false;
      pinchDist = 0;
    });

    document.getElementById("zoom-in-btn").addEventListener("click", () => {
      const rect = viewportEl.getBoundingClientRect();
      zoomAt(rect.width / 2, rect.height / 2, 1.2);
    });
    document.getElementById("zoom-out-btn").addEventListener("click", () => {
      const rect = viewportEl.getBoundingClientRect();
      zoomAt(rect.width / 2, rect.height / 2, 0.82);
    });
    document.getElementById("zoom-fit-btn").addEventListener("click", fitToView);

    let resizeTimer;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => fitToView(), 120);
    });
  }

  function getTouchDist(touches) {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.hypot(dx, dy);
  }

  function zoomAt(mx, my, factor) {
    const newScale = Math.min(2.2, Math.max(0.28, scale * factor));
    const ratio = newScale / scale;
    tx = mx - (mx - tx) * ratio;
    ty = my - (my - ty) * ratio;
    scale = newScale;
    applyTransform();
  }

  function initials(name) {
    return (name || "?")
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0] || "")
      .join("")
      .toUpperCase();
  }

  function formatDates(p) {
    if (p.birth_year && p.death_year) return `${p.birth_year} – ${p.death_year}`;
    if (p.birth_year && p.is_living) return `b. ${p.birth_year}`;
    if (p.birth_year) return `b. ${p.birth_year}`;
    if (p.death_year) return `d. ${p.death_year}`;
    return p.is_living ? "Living" : "";
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /**
   * Compute multi-generation layout with couples paired horizontally and children centered beneath parents.
   */
  function computeLayout(people, relationships) {
    const byId = new Map(people.map((p) => [p.id, p]));
    const parentsOf = new Map();
    const childrenOf = new Map();
    const spousesOf = new Map();

    for (const p of people) {
      parentsOf.set(p.id, []);
      childrenOf.set(p.id, []);
      spousesOf.set(p.id, []);
    }

    for (const r of relationships) {
      if (!byId.has(r.person1_id) || !byId.has(r.person2_id)) continue;
      if (r.type === "parent_child") {
        parentsOf.get(r.person2_id).push(r.person1_id);
        childrenOf.get(r.person1_id).push(r.person2_id);
      } else if (r.type === "spouse") {
        spousesOf.get(r.person1_id).push(r.person2_id);
        spousesOf.get(r.person2_id).push(r.person1_id);
      }
    }

    // 1. Assign generation numbers (longest path from roots + spouse alignment)
    const gen = new Map();
    for (const p of people) gen.set(p.id, 0);

    for (let iter = 0; iter < people.length + 2; iter++) {
      let changed = false;
      for (const r of relationships) {
        if (!byId.has(r.person1_id) || !byId.has(r.person2_id)) continue;
        if (r.type === "parent_child") {
          const g1 = gen.get(r.person1_id);
          const g2 = gen.get(r.person2_id);
          if (g2 < g1 + 1) {
            gen.set(r.person2_id, g1 + 1);
            changed = true;
          }
        } else if (r.type === "spouse") {
          const g1 = gen.get(r.person1_id);
          const g2 = gen.get(r.person2_id);
          const m = Math.max(g1, g2);
          if (g1 !== m) {
            gen.set(r.person1_id, m);
            changed = true;
          }
          if (g2 !== m) {
            gen.set(r.person2_id, m);
            changed = true;
          }
        }
      }
      if (!changed) break;
    }

    // 2. Group each generation into Family Units (couples or singles)
    const maxGen = Math.max(0, ...Array.from(gen.values()));
    const genUnits = Array.from({ length: maxGen + 1 }, () => []);
    const placed = new Set();

    for (let g = 0; g <= maxGen; g++) {
      const members = people
        .filter((p) => gen.get(p.id) === g)
        .sort((a, b) => (a.birth_year || "9999").localeCompare(b.birth_year || "9999") || a.id - b.id);

      for (const p of members) {
        if (placed.has(p.id)) continue;
        const spouse = (spousesOf.get(p.id) || []).find(
          (sid) => !placed.has(sid) && gen.get(sid) === g
        );
        if (spouse !== undefined) {
          placed.add(p.id);
          placed.add(spouse);
          genUnits[g].push([p.id, spouse]);
        } else {
          placed.add(p.id);
          genUnits[g].push([p.id]);
        }
      }
    }

    // 3. Position rows top-down, ordering children by parent X-center
    const pos = new Map();
    let maxRowWidth = 0;
    const rowWidths = [];

    for (let g = 0; g <= maxGen; g++) {
      const units = genUnits[g];
      if (g > 0) {
        units.sort((uA, uB) => {
          const avgParentX = (unit) => {
            const pxs = [];
            for (const pid of unit) {
              for (const parId of parentsOf.get(pid) || []) {
                if (pos.has(parId)) pxs.push(pos.get(parId).x + CARD_W / 2);
              }
            }
            return pxs.length ? pxs.reduce((a, b) => a + b, 0) / pxs.length : 1e9;
          };
          return avgParentX(uA) - avgParentX(uB);
        });
      }

      let cursor = 0;
      for (const unit of units) {
        const y = PAD + g * (CARD_H + GEN_GAP);
        if (unit.length === 2) {
          pos.set(unit[0], { x: PAD + cursor, y });
          pos.set(unit[1], { x: PAD + cursor + CARD_W + COUPLE_GAP, y });
          cursor += CARD_W * 2 + COUPLE_GAP + UNIT_GAP;
        } else {
          pos.set(unit[0], { x: PAD + cursor, y });
          cursor += CARD_W + UNIT_GAP;
        }
      }
      const w = Math.max(0, cursor - UNIT_GAP);
      rowWidths.push(w);
      if (w > maxRowWidth) maxRowWidth = w;
    }

    // Center each row horizontally relative to the widest row
    for (let g = 0; g <= maxGen; g++) {
      const offset = (maxRowWidth - rowWidths[g]) / 2;
      if (offset <= 0) continue;
      for (const unit of genUnits[g]) {
        for (const pid of unit) {
          const p = pos.get(pid);
          if (p) p.x += offset;
        }
      }
    }

    const totalW = maxRowWidth + PAD * 2;
    const totalH = (maxGen + 1) * CARD_H + maxGen * GEN_GAP + PAD * 2;
    return { pos, width: Math.max(totalW, 600), height: Math.max(totalH, 400), parentsOf };
  }

  function render(people, relationships) {
    nodesEl.innerHTML = "";
    linksEl.innerHTML = "";
    positions.clear();

    if (!people || people.length === 0) {
      emptyEl.classList.remove("hidden");
      return;
    }
    emptyEl.classList.add("hidden");

    const layout = computeLayout(people, relationships);
    positions = layout.pos;
    bounds = { width: layout.width, height: layout.height };

    linksEl.setAttribute("width", layout.width);
    linksEl.setAttribute("height", layout.height);

    const svgParts = [];

    // Draw spouse connectors
    const spousePairs = new Set();
    for (const r of relationships) {
      if (r.type !== "spouse") continue;
      const a = positions.get(r.person1_id);
      const b = positions.get(r.person2_id);
      if (!a || !b) continue;
      const [left, right] = a.x <= b.x ? [a, b] : [b, a];
      const y = left.y + CARD_H / 2;
      const x1 = left.x + CARD_W;
      const x2 = right.x;
      svgParts.push(
        `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="#C27B58" stroke-width="2.5" />`
      );
      svgParts.push(
        `<circle cx="${(x1 + x2) / 2}" cy="${y}" r="4.5" fill="#FAF7F2" stroke="#C27B58" stroke-width="2" />`
      );
      spousePairs.add(`${Math.min(r.person1_id, r.person2_id)}-${Math.max(r.person1_id, r.person2_id)}`);
    }

    // Draw parent -> child connectors (grouped by parent set for clean tree lines)
    for (const p of people) {
      const pars = (layout.parentsOf.get(p.id) || []).filter((pid) => positions.has(pid));
      const childPos = positions.get(p.id);
      if (!pars.length || !childPos) continue;

      let originX, originY;
      if (pars.length >= 2) {
        const p1 = positions.get(pars[0]);
        const p2 = positions.get(pars[1]);
        const key = `${Math.min(pars[0], pars[1])}-${Math.max(pars[0], pars[1])}`;
        if (spousePairs.has(key)) {
          originX = (p1.x + CARD_W / 2 + p2.x + CARD_W / 2) / 2;
          originY = Math.max(p1.y, p2.y) + CARD_H / 2;
        } else {
          originX = (p1.x + p2.x) / 2 + CARD_W / 2;
          originY = Math.max(p1.y, p2.y) + CARD_H;
        }
      } else {
        const p1 = positions.get(pars[0]);
        originX = p1.x + CARD_W / 2;
        originY = p1.y + CARD_H;
      }

      const targetX = childPos.x + CARD_W / 2;
      const targetY = childPos.y;
      const midY = originY + (targetY - originY) * 0.55;

      svgParts.push(
        `<path d="M ${originX} ${originY} L ${originX} ${midY} L ${targetX} ${midY} L ${targetX} ${targetY}" fill="none" stroke="#9EA8A1" stroke-width="2" stroke-linejoin="round" />`
      );
    }

    linksEl.innerHTML = svgParts.join("");

    // Render person cards
    const frag = document.createDocumentFragment();
    for (const p of people) {
      const pt = positions.get(p.id);
      if (!pt) continue;
      const card = document.createElement("div");
      card.className = `person-card ${p.gender ? `gender-${p.gender}` : ""}`;
      card.dataset.personId = String(p.id);
      card.style.left = `${pt.x}px`;
      card.style.top = `${pt.y}px`;

      const avatarHtml = p.photo_url
        ? `<img src="${escapeHtml(p.photo_url)}" alt="" loading="lazy" />`
        : escapeHtml(initials(p.full_name));

      card.innerHTML = `
        <div class="avatar">${avatarHtml}</div>
        <div class="card-info">
          <div class="card-name">${escapeHtml(p.full_name)}</div>
          <div class="card-dates">${escapeHtml(formatDates(p))}</div>
          ${p.birthplace ? `<div class="card-place">${escapeHtml(p.birthplace)}</div>` : ""}
        </div>
      `;

      card.addEventListener("click", (e) => {
        if (dragMoved) return;
        e.stopPropagation();
        if (onSelectCallback) onSelectCallback(p.id);
      });

      frag.appendChild(card);
    }
    nodesEl.appendChild(frag);
  }

  function fitToView() {
    if (!viewportEl) return;
    const rect = viewportEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const sx = (rect.width - 40) / bounds.width;
    const sy = (rect.height - 40) / bounds.height;
    scale = Math.min(1.05, Math.max(0.32, Math.min(sx, sy)));
    tx = (rect.width - bounds.width * scale) / 2;
    ty = Math.max(20, (rect.height - bounds.height * scale) / 2);
    applyTransform();
  }

  function focusPerson(personId) {
    const pt = positions.get(personId);
    if (!pt || !viewportEl) return;
    const rect = viewportEl.getBoundingClientRect();
    scale = Math.max(scale, 0.95);
    tx = rect.width / 2 - (pt.x + CARD_W / 2) * scale;
    ty = rect.height / 2 - (pt.y + CARD_H / 2) * scale;
    applyTransform();

    nodesEl.querySelectorAll(".person-card.highlighted").forEach((el) =>
      el.classList.remove("highlighted")
    );
    const target = nodesEl.querySelector(`.person-card[data-person-id="${personId}"]`);
    if (target) {
      target.classList.add("highlighted");
      setTimeout(() => target.classList.remove("highlighted"), 2600);
    }
  }

  return {
    init,
    render,
    fitToView,
    focusPerson,
  };
})();

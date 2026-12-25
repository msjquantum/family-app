/**
 * Interactive Pan & Zoom Multi-Generational Family Tree Renderer
 * - Subtree-aligned layout (zero crossing lines, clear branch separation)
 * - Tightly paired married couples vs. clearly grouped sibling clusters
 * - Color-coded connectors (thicker forest-green sibling bus vs. terracotta spouse connector)
 * - Collapsible branches (+N / -) for scaling to hundreds of relatives
 */
window.FamilyTreeView = (() => {
  const CARD_W = 236;
  const CARD_H = 92;
  const COUPLE_GAP = 14;
  const SIBLING_GAP = 44;
  const BRANCH_GAP = 104;
  const GEN_GAP = 152;
  const PAD = 90;

  let viewportEl, stageEl, linksEl, nodesEl, emptyEl;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let positions = new Map();
  let bounds = { width: 800, height: 600 };
  let onSelectCallback = null;

  // Keep latest data for re-render on collapse/expand
  let lastPeople = [];
  let lastRelationships = [];
  const collapsedKeys = new Set();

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
    viewportEl.addEventListener("mousedown", (e) => {
      if (
        e.target.closest(".tree-controls") ||
        e.target.closest(".tree-legend") ||
        e.target.closest(".fab") ||
        e.target.closest(".collapse-pill")
      ) {
        return;
      }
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

    viewportEl.addEventListener(
      "touchstart",
      (e) => {
        if (
          e.target.closest(".tree-controls") ||
          e.target.closest(".tree-legend") ||
          e.target.closest(".fab") ||
          e.target.closest(".collapse-pill")
        ) {
          return;
        }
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

    const expandAllBtn = document.getElementById("expand-all-btn");
    if (expandAllBtn) {
      expandAllBtn.addEventListener("click", () => {
        collapsedKeys.clear();
        render(lastPeople, lastRelationships);
        fitToView();
      });
    }

    // Auto-hide connection legend after 4s; allow toggling anytime via '?'
    const legendEl = document.getElementById("tree-legend");
    const legendBtn = document.getElementById("legend-toggle-btn");
    if (legendEl) {
      let legendTimer = setTimeout(() => legendEl.classList.add("auto-hidden"), 4000);
      if (legendBtn) {
        legendBtn.addEventListener("click", () => {
          clearTimeout(legendTimer);
          const willShow = legendEl.classList.contains("auto-hidden");
          legendEl.classList.toggle("auto-hidden", !willShow);
          if (willShow) {
            legendTimer = setTimeout(() => legendEl.classList.add("auto-hidden"), 5000);
          }
        });
      }
    }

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
    const newScale = Math.min(2.2, Math.max(0.22, scale * factor));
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
    if (p.birth_year && p.death_year) return `(${p.birth_year} – ${p.death_year})`;
    if (p.birth_year) return `(${p.birth_year} – )`;
    if (p.death_year) return `( – ${p.death_year})`;
    return "";
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /**
   * Build hierarchical family units (couples or singles) and compute subtree-aligned layout.
   */
  function buildTreeLayout(people, relationships) {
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
        if (!parentsOf.get(r.person2_id).includes(r.person1_id)) {
          parentsOf.get(r.person2_id).push(r.person1_id);
        }
        if (!childrenOf.get(r.person1_id).includes(r.person2_id)) {
          childrenOf.get(r.person1_id).push(r.person2_id);
        }
      } else if (r.type === "spouse") {
        if (!spousesOf.get(r.person1_id).includes(r.person2_id)) {
          spousesOf.get(r.person1_id).push(r.person2_id);
        }
        if (!spousesOf.get(r.person2_id).includes(r.person1_id)) {
          spousesOf.get(r.person2_id).push(r.person1_id);
        }
      }
    }

    const sortPeople = (ids) =>
      [...ids].sort((a, b) => {
        const pa = byId.get(a);
        const pb = byId.get(b);
        return (
          (pa.birth_year || "9999").localeCompare(pb.birth_year || "9999") ||
          a - b
        );
      });

    // Helper: create a unit anchored on primaryId + optional primary spouse
    const visitedPeople = new Set();
    const units = [];

    function createUnit(primaryId, depth) {
      if (visitedPeople.has(primaryId)) return null;
      visitedPeople.add(primaryId);

      // Pair with first unvisited spouse (prefer placing spouse without parents in this tree)
      const spouseCandidates = spousesOf.get(primaryId) || [];
      let spouseId = null;
      for (const sid of spouseCandidates) {
        if (!visitedPeople.has(sid)) {
          spouseId = sid;
          visitedPeople.add(sid);
          break;
        }
      }

      let members;
      if (spouseId !== null) {
        const g1 = (byId.get(primaryId)?.gender || "").toLowerCase();
        const g2 = (byId.get(spouseId)?.gender || "").toLowerCase();
        if (g1 === "female" && g2 === "male") {
          members = [spouseId, primaryId];
        } else {
          members = [primaryId, spouseId];
        }
      } else {
        members = [primaryId];
      }
      const key = members.slice().sort((a, b) => a - b).join("-");

      // Collect all children of either member in this unit
      const childSet = new Set();
      for (const mid of members) {
        for (const cid of childrenOf.get(mid) || []) {
          childSet.add(cid);
        }
      }

      const sortedChildIds = sortPeople(Array.from(childSet));
      const childUnits = [];
      for (const cid of sortedChildIds) {
        const cu = createUnit(cid, depth + 1);
        if (cu) childUnits.push(cu);
      }

      const unit = {
        key,
        bloodlineId: primaryId,
        members,
        depth,
        children: childUnits,
        unitWidth: members.length === 2 ? CARD_W * 2 + COUPLE_GAP : CARD_W,
        subtreeWidth: 0,
        totalDescendants: 0,
        x: 0,
        y: 0,
      };
      units.push(unit);
      return unit;
    }

    // Identify root candidates: people with no parents whose spouses also have no parents
    const rootCandidates = sortPeople(
      people
        .filter((p) => (parentsOf.get(p.id) || []).length === 0)
        .map((p) => p.id)
    );

    // Prioritize roots that have no spouse with parents (avoid starting at an in-law whose spouse has parents above)
    const primaryRoots = rootCandidates.filter((pid) =>
      (spousesOf.get(pid) || []).every((sid) => (parentsOf.get(sid) || []).length === 0)
    );

    const rootUnits = [];
    for (const rid of primaryRoots) {
      const u = createUnit(rid, 0);
      if (u) rootUnits.push(u);
    }
    // Catch any remaining unvisited people (disconnected or cyclic edge cases)
    for (const p of people) {
      if (!visitedPeople.has(p.id)) {
        const u = createUnit(p.id, 0);
        if (u) rootUnits.push(u);
      }
    }

    // Bottom-up pass: count descendants and compute subtree widths
    function measure(unit) {
      let descCount = 0;
      for (const c of unit.children) {
        measure(c);
        descCount += c.members.length + c.totalDescendants;
      }
      unit.totalDescendants = descCount;

      const isCollapsed = collapsedKeys.has(unit.key);
      if (isCollapsed || unit.children.length === 0) {
        unit.subtreeWidth = unit.unitWidth;
      } else {
        const childrenSpan =
          unit.children.reduce((acc, c) => acc + c.subtreeWidth, 0) +
          SIBLING_GAP * (unit.children.length - 1);
        unit.subtreeWidth = Math.max(unit.unitWidth, childrenSpan);
      }
    }

    for (const r of rootUnits) measure(r);

    // Top-down pass: assign exact (x, y) coordinates
    const pos = new Map();
    const visibleUnits = [];
    const coupleFrames = [];
    const siblingGroups = [];
    const collapseControls = [];
    let maxGen = 0;

    function place(unit, leftX, depth) {
      if (depth > maxGen) maxGen = depth;
      const y = PAD + depth * (CARD_H + GEN_GAP);
      const unitLeft = leftX + (unit.subtreeWidth - unit.unitWidth) / 2;

      unit.x = unitLeft;
      unit.y = y;
      visibleUnits.push(unit);

      if (unit.members.length === 2) {
        pos.set(unit.members[0], { x: unitLeft, y });
        pos.set(unit.members[1], { x: unitLeft + CARD_W + COUPLE_GAP, y });
        coupleFrames.push({
          x: unitLeft - 8,
          y: y - 8,
          w: CARD_W * 2 + COUPLE_GAP + 16,
          h: CARD_H + 16,
          leftId: unit.members[0],
          rightId: unit.members[1],
        });
      } else {
        pos.set(unit.members[0], { x: unitLeft, y });
      }

      if (unit.children.length > 0) {
        const isCollapsed = collapsedKeys.has(unit.key);
        const parentCenterX = unitLeft + unit.unitWidth / 2;
        const trunkStartY = unit.members.length === 2 ? y + CARD_H / 2 : y + CARD_H;

        collapseControls.push({
          key: unit.key,
          x: parentCenterX,
          y: y + CARD_H + 18,
          collapsed: isCollapsed,
          count: unit.totalDescendants,
        });

        if (!isCollapsed) {
          const childrenSpan =
            unit.children.reduce((acc, c) => acc + c.subtreeWidth, 0) +
            SIBLING_GAP * (unit.children.length - 1);
          let cursor = leftX + (unit.subtreeWidth - childrenSpan) / 2;

          const childAnchors = [];
          for (const c of unit.children) {
            place(c, cursor, depth + 1);
            // Connect to the bloodline child, not their spouse
            const childPt = pos.get(c.bloodlineId);
            childAnchors.push({
              x: childPt.x + CARD_W / 2,
              y: childPt.y,
            });
            cursor += c.subtreeWidth + SIBLING_GAP;
          }

          siblingGroups.push({
            parentCenterX,
            trunkStartY,
            busY: y + CARD_H + GEN_GAP * 0.54,
            children: childAnchors,
          });
        }
      }
    }

    let rootCursor = PAD;
    for (const r of rootUnits) {
      place(r, rootCursor, 0);
      rootCursor += r.subtreeWidth + BRANCH_GAP;
    }

    const totalW = Math.max(640, rootCursor - BRANCH_GAP + PAD);
    const totalH = (maxGen + 1) * CARD_H + maxGen * GEN_GAP + PAD * 2;

    return {
      pos,
      width: totalW,
      height: totalH,
      maxGen,
      coupleFrames,
      siblingGroups,
      collapseControls,
    };
  }

  function render(people, relationships) {
    lastPeople = people || [];
    lastRelationships = relationships || [];

    nodesEl.innerHTML = "";
    linksEl.innerHTML = "";
    positions.clear();

    if (!lastPeople.length) {
      emptyEl.classList.remove("hidden");
      return;
    }
    emptyEl.classList.add("hidden");

    const layout = buildTreeLayout(lastPeople, lastRelationships);
    positions = layout.pos;
    bounds = { width: layout.width, height: layout.height };

    linksEl.setAttribute("width", layout.width);
    linksEl.setAttribute("height", layout.height);

    const svgParts = [];

    // 1. Subtle warm framing pills around married couples
    for (const cf of layout.coupleFrames) {
      svgParts.push(
        `<rect x="${cf.x}" y="${cf.y}" width="${cf.w}" height="${cf.h}" rx="18" fill="rgba(194, 109, 45, 0.06)" stroke="rgba(194, 109, 45, 0.28)" stroke-width="1.5" stroke-dasharray="5 4" />`
      );
      const a = positions.get(cf.leftId);
      const b = positions.get(cf.rightId);
      const y = a.y + CARD_H / 2;
      const x1 = a.x + CARD_W;
      const x2 = b.x;
      svgParts.push(
        `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="#C26D2D" stroke-width="2.5" />`
      );
      svgParts.push(
        `<circle cx="${(x1 + x2) / 2}" cy="${y}" r="4.5" fill="#FDF1E6" stroke="#C26D2D" stroke-width="2" />`
      );
    }

    // 2. Parent -> Child (Forest Green) & Sibling Bar (Thicker Royal Blue)
    for (const sg of layout.siblingGroups) {
      const { parentCenterX, trunkStartY, busY, children } = sg;
      // Vertical parent trunk down to busY (Forest Green)
      svgParts.push(
        `<line x1="${parentCenterX}" y1="${trunkStartY}" x2="${parentCenterX}" y2="${busY}" stroke="#2E5E4E" stroke-width="3" stroke-linecap="round" />`
      );

      if (children.length === 1) {
        const ch = children[0];
        svgParts.push(
          `<path d="M ${parentCenterX} ${busY} L ${ch.x} ${busY} L ${ch.x} ${ch.y}" fill="none" stroke="#2E5E4E" stroke-width="2.8" stroke-linejoin="round" />`
        );
      } else if (children.length > 1) {
        // Parent -> Child vertical drops into each child (Forest Green)
        for (const ch of children) {
          svgParts.push(
            `<line x1="${ch.x}" y1="${busY}" x2="${ch.x}" y2="${ch.y}" stroke="#2E5E4E" stroke-width="2.8" />`
          );
        }
        // Horizontal Sibling Bus Bar uniting brothers & sisters (Thicker Royal Blue)
        const minX = Math.min(...children.map((c) => c.x));
        const maxX = Math.max(...children.map((c) => c.x));
        // If parentCenterX lies outside [minX, maxX], bridge to it in green first
        if (parentCenterX < minX) {
          svgParts.push(
            `<line x1="${parentCenterX}" y1="${busY}" x2="${minX}" y2="${busY}" stroke="#2E5E4E" stroke-width="2.8" />`
          );
        } else if (parentCenterX > maxX) {
          svgParts.push(
            `<line x1="${maxX}" y1="${busY}" x2="${parentCenterX}" y2="${busY}" stroke="#2E5E4E" stroke-width="2.8" />`
          );
        }
        svgParts.push(
          `<line x1="${minX}" y1="${busY}" x2="${maxX}" y2="${busY}" stroke="#2B5B84" stroke-width="4.2" stroke-linecap="round" />`
        );
        for (const ch of children) {
          svgParts.push(
            `<circle cx="${ch.x}" cy="${busY}" r="3.6" fill="#2B5B84" />`
          );
        }
      }
    }

    // 3. Subtle Generation row labels on the left margin
    for (let g = 0; g <= layout.maxGen; g++) {
      const y = PAD + g * (CARD_H + GEN_GAP) + CARD_H / 2 + 4;
      svgParts.push(
        `<text x="18" y="${y}" fill="#9AA49D" font-size="11" font-weight="700" font-family="system-ui, sans-serif" letter-spacing="0.06em">GEN ${g + 1}</text>`
      );
    }

    linksEl.innerHTML = svgParts.join("");

    // 4. Render visible person cards
    const frag = document.createDocumentFragment();
    for (const p of lastPeople) {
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

      const datesStr = formatDates(p);
      card.innerHTML = `
        <div class="avatar">${avatarHtml}</div>
        <div class="card-info">
          <div class="card-name">${escapeHtml(p.full_name)}</div>
          ${datesStr ? `<div class="card-dates">${escapeHtml(datesStr)}</div>` : ""}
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

    // 5. Render Collapse / Expand Branch Pills
    for (const ctrl of layout.collapseControls) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `collapse-pill ${ctrl.collapsed ? "is-collapsed" : ""}`;
      btn.style.left = `${ctrl.x}px`;
      btn.style.top = `${ctrl.y}px`;
      btn.title = ctrl.collapsed
        ? `Expand ${ctrl.count} descendant(s)`
        : "Collapse this branch";
      btn.textContent = ctrl.collapsed ? `+${ctrl.count}` : "−";
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (collapsedKeys.has(ctrl.key)) {
          collapsedKeys.delete(ctrl.key);
        } else {
          collapsedKeys.add(ctrl.key);
        }
        render(lastPeople, lastRelationships);
      });
      frag.appendChild(btn);
    }

    nodesEl.appendChild(frag);
  }

  function fitToView() {
    if (!viewportEl) return;
    const rect = viewportEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const sx = (rect.width - 48) / bounds.width;
    const sy = (rect.height - 48) / bounds.height;
    scale = Math.min(1.05, Math.max(0.26, Math.min(sx, sy)));
    tx = (rect.width - bounds.width * scale) / 2;
    ty = Math.max(20, (rect.height - bounds.height * scale) / 2);
    applyTransform();
  }

  function focusPerson(personId) {
    // If person is inside a collapsed branch, expand all so we can focus them
    if (!positions.has(personId) && collapsedKeys.size > 0) {
      collapsedKeys.clear();
      render(lastPeople, lastRelationships);
    }
    const pt = positions.get(personId);
    if (!pt || !viewportEl) return;
    const rect = viewportEl.getBoundingClientRect();
    scale = Math.max(scale, 0.92);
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

/* ============================================================
   CityU Pedia · 课程评价中心（reviews.html）
   两个下拉菜单：学院 → 院系 → 该系课程列表；点击课程直接
   跳转到课程详情页（course.html），在课程详情页查看同学测评
   与提交评价。评价数据与 course.html 共用同一张 Supabase
   course_reviews 表，单独评价与排课时评价全部收录。
   ============================================================ */
(function () {
  "use strict";

  const MSDS = window.MSDS || {};

  // 复用 shared.js 的国际化（MSDS.t / MSDS.applyLang），避免自建表覆盖全站文本
  function t(key) {
    return typeof MSDS.t === "function" ? MSDS.t(key) : key;
  }

  // 页面级统计
  let stats = { courses: 0, reviews: 0, avg: 0 };

  // 当前院系课程（含名称等元信息）
  let currentCourses = [];

  // 全站课程数据（搜索用）
  let allData = null;
  let allCourses = [];
  let searchQuery = "";
  let viewRequest = 0;
  let reviewsPending = false;

  // ============ 构建 学院 → 院系 → 课程 层级 ============
  // 依据 programmes 中的 college / department 归类课程
  function buildHierarchy(data) {
    const colleges = new Map(); // college -> Map(dept -> [course, ...])
    (data.courses || []).forEach((course) => {
      const seen = new Set();
      (course.programmes || []).forEach((code) => {
        const prog = (data.programmes || []).find((p) => p.code === code);
        if (!prog) return;
        const college = prog.college || "其他学院";
        const dept = prog.department || "其他院系";
        const key = `${college}::${dept}`;
        if (seen.has(key)) return;
        seen.add(key);
        if (!colleges.has(college)) colleges.set(college, new Map());
        const deptMap = colleges.get(college);
        if (!deptMap.has(dept)) deptMap.set(dept, []);
        if (!deptMap.get(dept).some((c) => c.code === course.code)) {
          deptMap.get(dept).push(course);
        }
      });
    });
    return colleges;
  }

  function fillCollegeSelect(colleges) {
    const select = document.getElementById("college-select");
    if (!select) return;
    select.innerHTML = "";
    Array.from(colleges.keys()).sort().forEach((college) => {
      const option = document.createElement("option");
      option.value = college;
      option.textContent = college;
      select.appendChild(option);
    });
  }

  function fillDepartmentSelect(colleges, college) {
    const select = document.getElementById("department-select");
    if (!select) return;
    select.innerHTML = "";
    const deptMap = colleges.get(college);
    if (!deptMap) return;
    Array.from(deptMap.keys()).sort().forEach((dept) => {
      const option = document.createElement("option");
      option.value = dept;
      option.textContent = dept;
      select.appendChild(option);
    });
  }

  // ============ 课程列表（参考 cupedia.org/courses 列表行模式） ============
  // 每行：左侧代码+学分，中间课程标题，右侧"平均分/5 + 条评价"
  function courseCard(course, codeReviews) {
    const rows = codeReviews || [];
    const count = rows.length;
    const avg = count ? rows.reduce((s, r) => s + (Number(r.rating) || 0), 0) / count : 0;
    const rec = course.recommendation && course.recommendation.level !== "unknown"
      ? course.recommendation
      : null;
    // 云端有评价用云端平均分；否则用本地口碑分（3.5 等）
    const displayScore = avg || (rec && MSDS.ratingFor ? MSDS.ratingFor(rec) : null) || 0;
    const programmes = (course.programmes || []).join(" · ");
    const verdictBadge = rec && typeof MSDS.recommendationBadge === "function"
      ? MSDS.recommendationBadge(rec, true)
      : "";
    return `
      <article class="reviews-course-row" data-code="${MSDS.escapeHtml(course.code)}" tabindex="0" role="link" aria-label="查看 ${MSDS.escapeHtml(course.code)} 课程详情">
        <div class="reviews-course-row-main">
          <div class="reviews-course-row-head">
            <span class="reviews-course-code">${MSDS.escapeHtml(course.code)}</span>
            <span class="reviews-course-credit">${Number(course.credits) || "—"} 学分</span>
          </div>
          <h3 class="reviews-course-row-title">${MSDS.escapeHtml(course.programme_title || course.title || course.code)}</h3>
          ${verdictBadge ? `<div class="reviews-course-row-badges">${verdictBadge}</div>` : ""}
          <p class="reviews-course-programmes">${MSDS.escapeHtml(programmes)}</p>
        </div>
        <div class="reviews-course-row-side">
          <span class="reviews-course-avg">${displayScore ? `<b>${displayScore.toFixed(1)}</b><i>/5</i>` : `<span class="reviews-course-avg-empty">${course.reviews_loaded ? "暂无评分" : "评价加载中…"}</span>`}</span>
          <span class="reviews-course-count">${reviewsPending ? "加载中…" : `${count} ${MSDS.escapeHtml(t("reviews.reviews"))}`}</span>
        </div>
        <svg class="reviews-course-row-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
      </article>`;
  }

  function renderCourseList(courses, groupedReviews) {
    const container = document.getElementById("reviews-course-list");
    const empty = document.getElementById("reviews-course-empty");
    if (!container) return;
    if (!courses.length) {
      empty.hidden = false;
      empty.textContent = t("reviews.empty");
      container.innerHTML = "";
      return;
    }
    empty.hidden = true;
    // 有评价的课程排在前面，其余按课程代码；同一院系里大部分课没有评价，避免首屏全是“暂无评分”
    const rank = (course) => (groupedReviews[String(course.code)]?.length ? 2 : 0)
      + (course.recommendation && course.recommendation.level !== "unknown" ? 1 : 0);
    const sorted = courses
      .slice()
      .sort((a, b) => rank(b) - rank(a) || String(a.code).localeCompare(String(b.code)));
    container.innerHTML = sorted
      .map((course) => courseCard(course, groupedReviews[String(course.code)] || []))
      .join("");
    ensureListDelegation(container);
  }

  function ensureListDelegation(container) {
    if (container.dataset.delegated === "1") return;
    container.dataset.delegated = "1";
    const openFromEvent = (event) => {
      const card = event.target.closest(".reviews-course-row[data-code]");
      if (!card) return;
      const code = card.getAttribute("data-code");
      if (code) window.location.href = `course.html?code=${encodeURIComponent(code)}&from=reviews`;
    };
    container.addEventListener("click", openFromEvent);
    container.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        const card = event.target.closest(".reviews-course-row[data-code]");
        if (!card) return;
        event.preventDefault();
        openFromEvent(event);
      }
    });
  }

  // ============ 统计与列表刷新 ============
  function refreshCourseCards() {
    const dept = document.getElementById("department-select")?.value;
    if (!dept) return;
    loadDepartment(dept, true);
  }

  function refreshStats() {
    const c = document.getElementById("stat-courses");
    const r = document.getElementById("stat-reviews");
    const a = document.getElementById("stat-avg");
    if (c) c.textContent = stats.courses;
    if (r) r.textContent = reviewsPending ? "…" : stats.reviews;
    if (a) a.textContent = reviewsPending ? "…" : (stats.avg ? stats.avg.toFixed(1) : "—");
  }

  // 三个统计项统一描述“当前列出的课程”：此前课程总数是全站数字，
  // 而评价总数/平均分只统计当前院系，切换院系时两者对不上。
  function applyStats(courses, grouped) {
    const rows = courses.flatMap((course) => grouped[String(course.code)] || []);
    const sum = rows.reduce((total, row) => total + (Number(row.rating) || 0), 0);
    stats.courses = courses.length;
    stats.reviews = rows.length;
    stats.avg = rows.length ? sum / rows.length : 0;
    refreshStats();
  }

  // 加载某院系课程列表 + 批量云端评价
  function loadDepartment(dept, force) {
    showCourses(currentCourses);
  }

  const REVIEWS_PAGE_SIZE = 40;

  async function showCourses(courses, visibleLimit = REVIEWS_PAGE_SIZE) {
    const request = ++viewRequest;
    const totalCount = courses.length;
    const slice = courses.slice(0, visibleLimit);
    const codes = slice.map((course) => course.code);
    reviewsPending = true;
    renderCourseList(slice, {});
    applyStats(courses, {});
    const status = document.getElementById("reviews-loading-status");
    if (status) { status.hidden = false; status.textContent = "课程目录已就绪，正在加载当前列表的评价…"; }
    const results = await Promise.allSettled([
      MSDS.loadCourseDetails(codes, { sections: false }),
      MSDS.cloudReviewsEnabled() ? MSDS.fetchCloudReviewsBatch(codes) : Promise.resolve({})
    ]);
    if (request !== viewRequest) return;
    reviewsPending = false;
    const grouped = results[1].status === "fulfilled" ? results[1].value : {};
    renderCourseList(slice, grouped);
    applyStats(slice, grouped);
    const container = document.getElementById("reviews-course-list");
    if (container && totalCount > slice.length) {
      const moreWrap = document.createElement("div");
      moreWrap.style.cssText = "text-align:center;margin:1rem 0;";
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "button button-quiet";
      moreBtn.textContent = `加载更多（已显示 ${slice.length} / ${totalCount} 门）`;
      moreBtn.addEventListener("click", () => showCourses(courses, visibleLimit + REVIEWS_PAGE_SIZE));
      moreWrap.appendChild(moreBtn);
      container.appendChild(moreWrap);
    }
    if (status) {
      const failed = results.some((result) => result.status === "rejected");
      status.hidden = !failed;
      status.innerHTML = failed ? '部分评价加载失败。<button type="button">重试</button>' : "";
      status.querySelector("button")?.addEventListener("click", () => showCourses(courses, visibleLimit));
    }
  }

  // ============ 课程代码搜索（全站范围） ============
  // 输入课程代码（大小写不敏感，支持前缀匹配），在全站课程中查找并展示结果
  function searchAllCourses(query) {
    viewRequest++;
    const loadingStatus = document.getElementById("reviews-loading-status");
    if (loadingStatus) loadingStatus.hidden = true;
    const q = String(query || "").trim().toUpperCase();
    const container = document.getElementById("reviews-course-list");
    const empty = document.getElementById("reviews-course-empty");
    if (!container) return;
    if (!q) {
      // 清空搜索：回到当前院系视图
      const dept = document.getElementById("department-select")?.value;
      if (dept) {
        loadDepartment(dept);
      } else {
        empty.hidden = false;
        empty.textContent = t("reviews.empty");
        container.innerHTML = "";
      }
      return;
    }
    const matched = allCourses.filter((course) => {
      const codeUpper = String(course.code).toUpperCase();
      if (q.length < 2) return codeUpper.startsWith(q);
      return codeUpper.includes(q)
        || String(course.programme_title || course.title || "").toUpperCase().includes(q);
    });
    if (!matched.length) {
      empty.hidden = false;
      // textContent 已经不会解析 HTML，再转义会让 & < > 等字符原样显示成实体
      empty.textContent = `未找到与「${query}」匹配的课程`;
      container.innerHTML = "";
      stats.courses = 0;
      stats.reviews = 0;
      stats.avg = 0;
      refreshStats();
      return;
    }
    empty.hidden = true;
    showCourses(matched);
  }

  // ============ 初始化 ============
  async function init() {
    // 语言切换由 shared.js 的 initLangToggle 处理（含 applyLang），此处无需重复绑定；
    // 确保已保存的语言设置生效于静态 data-i18n 元素
    if (typeof MSDS.applyLang === "function") {
      MSDS.applyLang();
    }

    try {
      const data = await MSDS.loadCourseData();
      allData = data;
      allCourses = data.courses || [];
      const hierarchy = buildHierarchy(data);

      fillCollegeSelect(hierarchy);
      const collegeSelect = document.getElementById("college-select");
      const deptSelect = document.getElementById("department-select");
      const searchInput = document.getElementById("reviews-course-search");

      if (searchInput) {
        let searchTimer = null;
        searchInput.addEventListener("input", () => {
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => searchAllCourses(searchInput.value), 200);
        });
      }

      if (deptSelect) {
        deptSelect.addEventListener("change", () => {
          const dept = deptSelect.value;
          currentCourses = [];
          const deptMap = hierarchy.get(collegeSelect.value);
          if (deptMap && deptMap.has(dept)) {
            currentCourses = deptMap.get(dept).slice();
          }
          loadDepartment(dept);
        });
      }

      if (collegeSelect && collegeSelect.options.length) {
        collegeSelect.addEventListener("change", () => {
          fillDepartmentSelect(hierarchy, collegeSelect.value);
          if (deptSelect && deptSelect.options.length) {
            deptSelect.dispatchEvent(new Event("change"));
          }
        });
        // 默认学院与院系：优先同学当前排课项目所在的院系，否则取列表第一个
        const current = (data.programmes || []).find((p) => p.code === MSDS.getStoredProgramme?.());
        const homeCollege = current && hierarchy.has(current.college) ? current.college : null;
        if (homeCollege) collegeSelect.value = homeCollege;
        fillDepartmentSelect(hierarchy, collegeSelect.value);
        if (homeCollege && deptSelect && hierarchy.get(homeCollege).has(current.department)) {
          deptSelect.value = current.department;
        }
        if (deptSelect && deptSelect.options.length) {
          deptSelect.dispatchEvent(new Event("change"));
        }
      }
    } catch (error) {
      const empty = document.getElementById("reviews-course-empty");
      if (empty) {
        empty.hidden = false;
        empty.textContent = `课程数据加载失败：${error.message}`;
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();

(function () {
  "use strict";

  const DAYS = ["M", "T", "W", "R", "F", "S"];
  const SUNDAY = "U";
  const START_HOUR = 9;
  // 最晚的班次 22:50 结束（EE5436 T61、MGT6323 S02 等），时间轴需要留到 23:00
  const END_HOUR = 23;
  const COLORS = [
    ["#dceee6", "#145f49", "#0e4938"],
    ["#e1ecf4", "#275b83", "#204c6c"],
    ["#f8e9d7", "#a45b16", "#81440d"],
    ["#ebe6f3", "#65508d", "#514071"],
    ["#edf0d9", "#6d7b25", "#526018"],
    ["#f2e4e8", "#984a63", "#77364c"]
  ];

  let data = null;
  let courses = [];
  let programmes = [];
  let activeProgramme = MSDS.getStoredProgramme() || MSDS.DEFAULT_PROGRAMME;
  // 项目打包文件与课程目录并行下载（见 shared.js 的 preloadProgrammeBundle）
  MSDS.preloadProgrammeBundle?.(activeProgramme);
  let activeSemester = MSDS.getStoredSemester ? MSDS.getStoredSemester() : "SemA";
  let activeCollege = "";
  let activeDepartment = "";
  let selections = {};
  let searchTerm = "";
  let activeFilter = "all";
  let activeDay = "all";
  let activeSemesterFilter = activeSemester;
  let programmeLoadId = 0;
  let programmeLoadError = "";
  let clearArmedTimer = null;

  const listElement = document.getElementById("course-list");
  const selectedListElement = document.getElementById("selected-list");
  const clearButton = document.getElementById("clear-selection");

  function currentProgramme() {
    return MSDS.getProgramme(data, activeProgramme);
  }

  // 当前项目可选的课程（未标注归属的课程默认归入默认项目）
  function programmeCourses() {
    return courses.filter((course) => MSDS.courseProgrammes(course, data).includes(activeProgramme));
  }

  function requirementTypeOf(course) {
    return MSDS.getRequirementType(course, activeProgramme);
  }

  function courseByCode(code) {
    return courses.find((course) => course.code === code);
  }

  // 当前项目有周日班次时（法律学院调解实务、MBA 周末班等），课表和星期筛选追加周日
  function visibleDays() {
    const hasSunday = programmeCourses().some((course) =>
      course.eligible_sections.some((section) => MSDS.sectionDays(section).includes(SUNDAY)));
    return hasSunday ? [...DAYS, SUNDAY] : DAYS;
  }

  // 当前课表学期下的班次拆分；学期标签筛选为“全部”时不按学期拆
  function splitFor(course, semester = activeSemester) {
    return MSDS.splitSections(course.eligible_sections, semester);
  }

  // 从 prerequisites 里取出“且”关系的课程组，组内课程是“或”的关系：
  // "CS3334 and (MA2176 or MA2170 or MA2172)" → [[CS3334], [MA2176, MA2170, MA2172]]。
  // 只在课程代码紧邻 and 时切分，避免把 "Design and Analysis" 这类课程名切开。
  let knownCourseCodes = null;
  function getKnownCourseCodes() {
    if (!knownCourseCodes || knownCourseCodes.size !== courses.length) {
      knownCourseCodes = new Set(courses.map((c) => c.code));
    }
    return knownCourseCodes;
  }

  function prereqGroups(course) {
    const text = course?.prerequisites;
    if (!text || text === "Nil") return [];
    const known = getKnownCourseCodes();
    return String(text)
      .replace(/([A-Z0-9)])\s+and\s+(?=[A-Z]\d|\()/gi, "$1\n")
      .split(/[\n,，;；]/)
      .map((part) => [...new Set((part.match(/\b[A-Z]{2,5}\s?-?\d{4}[A-Z]?\b/g) || []).map((m) => m.replace(/\s|-/g, "")))])
      .map((codes) => codes.filter((code) => known.has(code)))
      .filter((codes) => codes.length);
  }

  // 该课程若加入课表，哪些先修要求尚未满足：每组内任一门已选即算满足
  function unmetPrereqs(course) {
    return prereqGroups(course)
      .map((codes) => ({ codes, met: codes.some((code) => selections[code]) }))
      .filter((group) => !group.met);
  }

  // 某个班次键对应的全部上课时间（同一 CRN 可能一周多次，多日班次按天拆开）
  function meetingsFor(course, key) {
    return course.eligible_sections
      .filter((item) => MSDS.sectionKey(item) === String(key))
      .flatMap(MSDS.sectionMeetings);
  }

  // 同一天同一时间出现多条记录（如同一节课分两个教室平行上课）时合并成一格，
  // 避免课表上出现“自己和自己冲突”的假重叠
  function uniqueMeetings(course, keys) {
    const byDayTime = new Map();
    keys.flatMap((key) => meetingsFor(course, key)).forEach((item) => {
      if (!item.time) return;
      const dtKey = `${item.day}|${item.time}`;
      const existing = byDayTime.get(dtKey);
      if (!existing) {
        byDayTime.set(dtKey, item);
        return;
      }
      const rooms = new Set([existing, item].map((s) => [s.building, s.room].filter(Boolean).join(" ")).filter(Boolean));
      if (rooms.size > 1) byDayTime.set(dtKey, { ...existing, building: "", room: [...rooms].join(" / ") });
    });
    return [...byDayTime.values()];
  }

  // 把所有"已选且为核心课"的事件提取出来，用来检测候选课是否与核心课冲突
  function coreEvents() {
    const out = [];
    programmeCourses().forEach((course) => {
      if (!selections[course.code]) return;
      if (requirementTypeOf(course) !== "core") return;
      uniqueMeetings(course, MSDS.selectionKeys(selections[course.code])).forEach((section) => {
        if (!MSDS.sectionDays(section).length) return;
        const [s, e] = section.time.split(" - ");
        out.push({ day: section.day, start: minutes(s), end: minutes(e), code: course.code });
      });
    });
    return out;
  }

  // 候选课程加入后是否会与"已选核心课"时间冲突（任一时段重叠即视为冲突）
  function conflictsWithCore(course, primaryCrn, tutorialCrn, precomputedCores) {
    const cores = precomputedCores || coreEvents();
    if (!cores.length) return false;
    const sections = uniqueMeetings(course, [primaryCrn, tutorialCrn].filter(Boolean)).map((section) => {
      const [st, et] = section.time.split(" - ");
      return { day: section.day, start: minutes(st), end: minutes(et) };
    });
    if (!sections.length) return false;
    return sections.some((s) => cores.some((c) => c.day === s.day && s.start < c.end && c.start < s.end));
  }

  function reloadSelections() {
    disarmClear();
    selections = MSDS.getStoredSelections(activeProgramme, activeSemester);
  }

  function disarmClear() {
    if (clearArmedTimer === null) return;
    clearTimeout(clearArmedTimer);
    clearArmedTimer = null;
    clearButton.textContent = MSDS.t("toolbar.clear");
  }

  // 把 "HH:MM" 转为分钟数（用于时间区间计算）
  function minutes(time) {
    const [hours, mins] = String(time || "").split(":").map(Number);
    return (hours || 0) * 60 + (mins || 0);
  }

  // 课表每小时对应的像素高度，与 CSS 的 --hour-height 保持一致
  // （移动端媒体查询会把变量压小，事件块的定位/高度必须跟着变）
  function hourPx() {
    const value = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--hour-height"));
    return Number.isFinite(value) && value > 0 ? value : 60;
  }

  function filterCourses() {
    const q = searchTerm.toLowerCase();
    return programmeCourses().filter((course) => {
      if (q) {
        const haystack = course._searchHaystack || (course._searchHaystack = `${course.code} ${course.programme_title}`.toLowerCase());
        if (!haystack.includes(q)) return false;
      }
      if (activeFilter !== "all") {
        const matchesFilter = (activeFilter === "core" || activeFilter === "elective")
          ? requirementTypeOf(course) === activeFilter
          : MSDS.getElectiveGroup(course, activeProgramme) === activeFilter;
        if (!matchesFilter) return false;
      }
      if (activeSemesterFilter !== "all" && !MSDS.courseOfferedInSemester(course, activeSemesterFilter)) {
        return false;
      }
      if (activeDay !== "all") {
        // 星期筛选看该学期（筛选“全部”时看所有学期）的主课在哪几天上课
        const { primaries } = splitFor(course, activeSemesterFilter === "all" ? "" : activeSemesterFilter);
        const primaryDays = primaries.flatMap((section) => MSDS.sectionDays(section));
        if (!primaryDays.includes(activeDay)) return false;
      }
      return true;
    });
  }

  function renderProgrammePills() {
    // 三级级联（可搜索下拉）：学院 → 系 → 硕士项目；默认展开当前项目所在的学院与院系
    ensureCascadeSelects();
    renderCollegeSelect();
    renderDepartmentSelect();
    renderProgrammeLevelSelect();
  }

  // 三个下拉组件的懒初始化（shared.js 提供的 createSearchSelect）
  let collegeSelect = null;
  let departmentSelect = null;
  let programmeSelect = null;

  function ensureCascadeSelects() {
    if (collegeSelect) return;
    const collegeSlot = document.getElementById("college-select");
    const departmentSlot = document.getElementById("department-select");
    const programmeSlot = document.getElementById("programme-select");
    if (!collegeSlot || !departmentSlot || !programmeSlot) return;
    collegeSelect = MSDS.createSearchSelect(collegeSlot, {
      placeholder: MSDS.t("college.placeholder"),
      searchPlaceholder: MSDS.t("college.search"),
      emptyText: "没有匹配的学院",
      onChange: (key) => switchCollege(key)
    });
    departmentSelect = MSDS.createSearchSelect(departmentSlot, {
      placeholder: MSDS.t("department.placeholder"),
      searchPlaceholder: MSDS.t("department.search"),
      emptyText: "没有匹配的院系",
      onChange: (key) => switchDepartment(key)
    });
    programmeSelect = MSDS.createSearchSelect(programmeSlot, {
      placeholder: MSDS.t("prog.placeholder"),
      searchPlaceholder: MSDS.t("prog.search"),
      emptyText: "没有匹配的项目",
      onChange: (code) => switchProgramme(code)
    });
    [collegeSlot, departmentSlot, programmeSlot].forEach((slot) => slot.setAttribute("aria-busy", "false"));
  }

  // 一级：学院
  function colleges() {
    const seen = new Set();
    const list = [];
    // 有课程数据的学院排在前面（学院字段来自项目数据）
    programmes.forEach((p) => {
      const key = p.college_en || "College of Computing";
      if (!seen.has(key)) {
        seen.add(key);
        list.push({ key, name_zh: p.college || "计算学院", name_en: key, has_programmes: true });
      }
    });
    // 其余学院（官方名称，来自数据文件 colleges 字段）：暂未收录课程，仅占位展示
    const extras = Array.isArray(data.colleges) ? data.colleges : [];
    extras.forEach((college) => {
      if (!college.name_en || seen.has(college.name_en)) return;
      seen.add(college.name_en);
      list.push({ key: college.name_en, name_zh: college.name_zh || college.name_en, name_en: college.name_en, has_programmes: false });
    });
    return list;
  }

  function collegeHasProgrammes() {
    return collegeProgrammes(activeCollege).length > 0;
  }

  function collegeProgrammes(collegeKey) {
    return programmes.filter((p) => (p.college_en || "College of Computing") === collegeKey);
  }

  function programmeAvailable(programme) {
    return programme.data_ready !== false
      && courses.some((course) => MSDS.courseProgrammes(course, data).includes(programme.code));
  }

  function renderCollegeSelect() {
    if (!collegeSelect) return;
    const list = colleges();
    const row = document.getElementById("college-row");
    if (row) row.hidden = list.length === 0;
    collegeSelect.setOptions(list.map((c) => ({
      value: c.key,
      label: c.name_zh,
      sub: c.name_en
    })), activeCollege);
  }

  // 二级：系
  function departments() {
    const seen = new Set();
    const list = [];
    collegeProgrammes(activeCollege).forEach((p) => {
      const key = p.department_en || p.department || "Department";
      if (!seen.has(key)) {
        seen.add(key);
        list.push({ key, name_zh: p.department || key, name_en: key });
      }
    });
    return list;
  }

  function renderDepartmentSelect() {
    if (!departmentSelect) return;
    const list = departments();
    if (!list.some((d) => d.key === activeDepartment)) activeDepartment = list.length ? list[0].key : "";
    const row = document.getElementById("department-row");
    if (row) row.hidden = list.length === 0;
    departmentSelect.setOptions(list.map((d) => ({
      value: d.key,
      label: d.name_zh,
      sub: d.name_en.replace(/^Department of /, "")
    })), activeDepartment);
  }

  // 三级：硕士项目
  function departmentProgrammes() {
    return collegeProgrammes(activeCollege).filter(
      (p) => (p.department_en || p.department || "Department") === activeDepartment
    );
  }

  function renderProgrammeLevelSelect() {
    if (!programmeSelect) return;
    const list = departmentProgrammes();
    const row = document.getElementById("programme-row");
    if (row) row.hidden = list.length === 0;
    programmeSelect.setOptions(list.map((programme) => {
      const available = programmeAvailable(programme);
      return {
        value: programme.code,
        label: `${programme.code} · ${programme.name_zh}`,
        sub: available ? programme.name_en : "课程数据待补充",
        disabled: !available
      };
    }), activeProgramme);
    const current = list.find((p) => p.code === activeProgramme);
    const hint = document.getElementById("programme-bar-hint");
    if (hint) hint.textContent = current ? `${current.name_zh}（${current.name_en}）` : "";
  }

  function renderProgrammeStats() {
    const programme = currentProgramme();
    // 学院暂无项目时：顶部学分统计展示占位，不渲染陈旧项目数据
    if (!collegeHasProgrammes()) {
      document.getElementById("stat-graduation").textContent = "—";
      document.getElementById("stat-requirement").textContent = "—";
      document.getElementById("programme-summary-name").textContent = "—";
      const emptyInfoLink = document.getElementById("programme-info-link");
      if (emptyInfoLink) emptyInfoLink.hidden = true;
      document.getElementById("data-note").textContent = "";
      return;
    }
    document.getElementById("stat-graduation").textContent = programme.graduation_credit_units
      ? `${programme.graduation_credit_units}`
      : "—";
    document.getElementById("stat-graduation-label").textContent = "毕业学分";
    const requirement = programme.requirement_credit_units;
    if (requirement && requirement.core != null && requirement.electives != null) {
      document.getElementById("stat-requirement").textContent = `${requirement.core} + ${requirement.electives}`;
      document.getElementById("stat-requirement-label").textContent = "核心 + 选修";
    } else {
      document.getElementById("stat-requirement").textContent = "以学院为准";
      document.getElementById("stat-requirement-label").textContent = "核心 + 选修学分";
    }
    document.getElementById("programme-summary-name").textContent = `${programme.code} · ${programme.name_zh}`;
    renderFilterRow(programme);
    renderTermFilter();
    // 课表表头的项目介绍链接
    const infoLink = document.getElementById("programme-info-link");
    if (infoLink) {
      if (programme.programme_url) {
        infoLink.href = programme.programme_url;
        infoLink.hidden = false;
        infoLink.title = `查看 ${programme.name_zh} 官方项目介绍`;
        infoLink.textContent = "项目介绍 ↗";
      } else {
        infoLink.hidden = true;
      }
    }
    document.getElementById("data-note").textContent = `课表快照：${data.schedule_as_of || ""}（Asia/Beijing），数据采集自 CityU AIMS 系统。名额和注册状态会变化，请以 CityU 系统为准。`;
  }

  // 若当前项目配置了选修分组（如 MSCY 的 Group I / Group II），在“选修”后追加对应筛选按钮
  function renderFilterRow(programme) {
    const row = document.querySelector(".filter-row");
    if (!row) return;
    row.querySelectorAll(".filter-pill-group").forEach((el) => el.remove());

    const groups = programme?.requirement_credit_units?.elective_groups;
    if (Array.isArray(groups) && groups.length) {
      const lang = MSDS.getStoredLang();
      let anchor = row.querySelector('[data-filter="elective"]');
      groups.forEach((group) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "filter-pill filter-pill-group";
        button.dataset.filter = group.key;
        button.textContent = lang === "en" ? group.label_en : group.label_zh;
        anchor?.insertAdjacentElement("afterend", button);
        anchor = button;
      });
    }

    const validFilters = ["all", "core", "elective", ...(groups || []).map((group) => group.key)];
    if (!validFilters.includes(activeFilter)) activeFilter = "all";
    row.querySelectorAll(".filter-pill").forEach((item) => item.classList.toggle("active", item.dataset.filter === activeFilter));
  }

  // 若当前项目的课程带有学期标签（如 MSCY 的 SemA/SemB），显示独立的学期筛选行；
  // 该维度与“核心/选修/分组”筛选相互独立，可同时生效（与 activeDay 的模式一致）
  function renderTermFilter() {
    const container = document.getElementById("term-filter");
    const row = document.getElementById("term-filter-row");
    if (!container || !row) return;

    const terms = [...new Set(programmeCourses().flatMap((course) => MSDS.courseTerms(course)))].sort();
    if (!terms.length) {
      container.hidden = true;
      row.innerHTML = "";
      activeSemesterFilter = "all";
      return;
    }
    container.hidden = false;
    if (!["all", ...terms].includes(activeSemesterFilter)) activeSemesterFilter = "all";
    row.innerHTML = [`<button class="term-filter-pill ${activeSemesterFilter === "all" ? "active" : ""}" type="button" data-term-filter="all">全部</button>`]
      .concat(terms.map((term) => `<button class="term-filter-pill ${MSDS.termBadgeClass(term)} ${activeSemesterFilter === term ? "active" : ""}" type="button" data-term-filter="${MSDS.escapeHtml(term)}">${MSDS.escapeHtml(term)}</button>`))
      .join("");
  }

  // 周日筛选按钮写在 index.html 里；当前项目没有周日班次时隐藏
  function renderDayFilter() {
    const sunday = document.querySelector('.day-filter-pill[data-day-filter="U"]');
    if (!sunday) return;
    sunday.hidden = !visibleDays().includes(SUNDAY);
    if (sunday.hidden && activeDay === SUNDAY) {
      activeDay = "all";
      document.querySelector('.day-filter-pill[data-day-filter="all"]')?.classList.add("active");
      sunday.classList.remove("active");
    }
  }

  function renderCourseList() {
    renderDayFilter();
    const filtered = filterCourses();
    if (!filtered.length) {
      listElement.innerHTML = '<div class="empty-list">当前项目下没有符合条件的课程</div>';
      return;
    }

    const hasAnySelection = Object.keys(selections).length > 0;
    const cachedCoreEvents = hasAnySelection ? coreEvents() : [];
    const isEn = MSDS.getStoredLang() === "en";
    const activeProgObj = currentProgramme();

    listElement.innerHTML = filtered.map((course) => {
      const rec = MSDS.getRecommendation(course);
      const isAdded = Boolean(selections[course.code]);
      // 只看当前课表学期的班次；该学期没有收录班次时 split.reference 为真，展示的是其他学期的参照班次
      const split = splitFor(course);
      const primaries = split.primaries;
      // 去重后的班次列表：用于“共几个班次”计数与“选择时间”下拉框（同一班次的多次上课时间不算多个选项）
      const primaryOptions = MSDS.uniqueByKey(primaries);
      const companions = MSDS.uniqueByKey(split.companions);
      const scheduleText = scheduleTextFor(primaries, split.reference);
      const selectedPrimary = selections[course.code]?.primaryCrn;
      // 尚未加入时默认停在面向本项目的班次（见 shared.js 的 makeDefaultSelection），而不是列表第一个
      const defaultPrimary = MSDS.makeDefaultSelection(course, activeSemester, activeProgramme).primaryCrn;
      const currentPrimary = primaryOptions.find((section) => MSDS.sectionKey(section) === String(selectedPrimary || defaultPrimary)) || primaryOptions[0] || null;
      const coreBadge = requirementTypeOf(course) === "core"
        ? '<span class="mini-badge core">核心</span>'
        : MSDS.recommendationBadge(rec, true);
      const groupInfo = MSDS.getElectiveGroupInfo(activeProgObj, MSDS.getElectiveGroup(course, activeProgramme));
      const groupBadge = groupInfo ? `<span class="mini-badge group">${MSDS.escapeHtml(groupInfo.label_zh)}</span>` : "";
      const termBadge = MSDS.courseTerms(course).map((term) => `<span class="mini-badge term ${MSDS.termBadgeClass(term)}">${MSDS.escapeHtml(term)}</span>`).join("");
      const myReview = MSDS.getCourseReview(course.code);
      const reviewBadge = myReview ? `<span class="mini-badge review" title="我的评价：${Number(myReview.rating)} 星${myReview.comment ? " · " + MSDS.escapeHtml(myReview.comment) : ""}">已评 ${Number(myReview.rating)}★</span>` : "";

      // 前置课未满足 / 与核心课冲突的提示（仅在用户已加入至少一门课时才有意义）
      const unmet = hasAnySelection ? unmetPrereqs(course) : [];
      const coreConflict = hasAnySelection
        && cachedCoreEvents.length > 0
        && !isAdded
        && requirementTypeOf(course) !== "core"
        && primaryOptions.some((opt) => conflictsWithCore(course, MSDS.sectionKey(opt), null, cachedCoreEvents));
      const blockedClasses = [];
      if (unmet.length) blockedClasses.push("has-prereq-warning");
      if (coreConflict) blockedClasses.push("has-core-conflict");
      const blockMsgZh = [
        unmet.length ? `先修课程未加入：${unmet.map((group) => group.codes.join(" 或 ")).join("、")}` : "",
        coreConflict ? "与核心课时间冲突" : ""
      ].filter(Boolean).join(" · ");
      const blockMsgEn = [
        unmet.length ? `Prerequisites not added: ${unmet.map((group) => group.codes.join(" or ")).join(", ")}` : "",
        coreConflict ? "Time conflict with core course" : ""
      ].filter(Boolean).join(" · ");
      const blockMsg = isEn ? blockMsgEn : blockMsgZh;
      const blockHtml = blockMsg
        ? `<div class="course-block-warning" role="status">⚠️ ${MSDS.escapeHtml(blockMsg)}</div>`
        : "";

      return `
        <article class="course-row ${blockedClasses.join(" ")}">
          ${blockHtml}
          <div class="course-row-main">
            <div class="course-code-line">
              <span class="course-code">${MSDS.escapeHtml(course.code)}</span>
              ${coreBadge}
              ${groupBadge}
              ${termBadge}
              ${reviewBadge}
            </div>
            <a class="course-title-link" href="course.html?code=${encodeURIComponent(course.code)}">${MSDS.escapeHtml(course.programme_title)}</a>
            <div class="course-meta"><span>${course.credits} 学分</span><span>${course.sections_loaded ? (split.reference ? `未收录 ${activeSemester} 班次` : `${primaryOptions.length} 个主课班次`) : "班次加载中…"}</span>${MSDS.ratingStars(rec, { withMeta: false }) ? `<span class="course-rating">${MSDS.ratingStars(rec, { withMeta: false })}</span>` : ""}</div>
            <div class="course-schedule" title="${MSDS.escapeHtml(scheduleText)}">${MSDS.escapeHtml(scheduleText)}</div>
            ${split.reference ? `<div class="section-note">${MSDS.escapeHtml(`未收录 ${activeSemester} 班次`)}，${MSDS.escapeHtml("以下为参照，实际时段以 AIMS 为准")}</div>` : ""}
            <div class="course-preview" aria-label="${MSDS.escapeHtml(course.code)} 课程预览">
              <p>${MSDS.escapeHtml(rec.summary)}</p>
              <div class="course-preview-tags">${rec.tags.slice(0, 3).map((tag) => `<span>${MSDS.escapeHtml(tag)}</span>`).join("") || `<span>${MSDS.escapeHtml(rec.verdict)}</span>`}</div>
            </div>
            ${primaryOptions.length > 1 ? `<label class="quick-section-picker"><span>选择时间</span><select data-quick-section="${MSDS.escapeHtml(course.code)}" aria-label="选择 ${MSDS.escapeHtml(course.code)} 上课时间">${sectionOptions(primaryOptions, currentPrimary ? MSDS.sectionKey(currentPrimary) : null)}</select></label>` : ""}
            ${sectionNoteHtml(currentPrimary)}
            ${companionSelectsHtml(course, split, companions, currentPrimary)}
          </div>
          ${(() => {
            // 所有已添加课程都显示为可再次点击取消的按钮，点击即可撤销选择
            if (!isAdded) {
              return `<button class="add-course" type="button" data-code="${MSDS.escapeHtml(course.code)}" aria-label="加入 ${MSDS.escapeHtml(course.code)}" title="加入课表" ${course.sections_loaded ? "" : "disabled"}>+</button>`;
            }
            return `<button class="add-course is-added is-removable" type="button" data-code="${MSDS.escapeHtml(course.code)}" aria-label="取消选择 ${MSDS.escapeHtml(course.code)}" title="点击取消选择">✓</button>`;
          })()}
        </article>`;
    }).join("");
  }

  // 卡片上的上课时段：按“星期 时间”去重后用 / 连接；参照其他学期的班次时加前缀提示
  function scheduleTextFor(primaries, reference) {
    const slots = [...new Set(primaries.flatMap((section) => MSDS.sectionDays(section).map((day) => `${MSDS.DAY_NAMES[day]} ${section.time}`)))];
    const text = slots.length ? slots.join(" / ") : "时间待定";
    // 前缀写班次实际所属的学期（如 SemA 参考），而不是当前课表学期
    return reference ? `${MSDS.sectionSemester(primaries[0])} 参考 · ${text}` : text;
  }

  // 当前班次的完整说明：下拉框太窄会把“仅限：…”截掉，这里单独显示一行；
  // 备注里没写明本项目时标为提醒，由同学自行对照 AIMS
  function sectionNoteHtml(section) {
    if (!section) return "";
    const restricted = MSDS.sectionRestrictedProgrammes(section);
    const unmatched = restricted.length > 0 && MSDS.sectionProgrammeScore(section, activeProgramme) === 0;
    const parts = [];
    if (restricted.length) {
      parts.push(`${unmatched ? "当前班次仅限：" : "仅限："}${restricted.join("、")}${unmatched ? "（未写明对本项目开放，请以 AIMS 为准）" : ""}`);
    }
    if (String(section.available).toUpperCase() === "FULL") parts.push("已满");
    if (section.web === "N") parts.push("非网页注册");
    const text = parts.join(" · ");
    return parts.length ? `<div class="section-note ${unmatched ? "is-warn" : ""}" title="${MSDS.escapeHtml(text)}">${MSDS.escapeHtml(text)}</div>` : "";
  }

  // 导修/实验班的下拉框：每个班族一个（T 导修、L 实验），已选的优先，否则取与主课同后缀的班次
  function companionSelectsHtml(course, split, companions, currentPrimary) {
    const savedKeys = MSDS.selectionKeys(selections[course.code]);
    const defaults = MSDS.pickCompanions(currentPrimary, companions);
    return split.families.map((family) => {
      const members = companions.filter((section) => String(section.section).trim().charAt(0).toUpperCase() === family);
      const picked = members.find((section) => savedKeys.includes(MSDS.sectionKey(section))) || defaults[family] || members[0];
      if (members.length < 2) return "";
      return `<label class="quick-section-picker"><span>选择 ${MSDS.T(MSDS.companionLabel(family))}</span><select data-code="${MSDS.escapeHtml(course.code)}" data-kind="companion" data-quick-tutorial="${MSDS.escapeHtml(course.code)}" data-family="${MSDS.escapeHtml(family)}" aria-label="选择 ${MSDS.escapeHtml(course.code)} ${MSDS.escapeHtml(MSDS.T(MSDS.companionLabel(family)))}">${sectionOptions(members, picked ? MSDS.sectionKey(picked) : null)}</select></label>`;
    }).join("") + sectionNoteHtml(companions.find((section) => savedKeys.includes(MSDS.sectionKey(section))));
  }

  function sectionOptions(sections, selectedKey) {
    return sections.map((section) => {
      const key = MSDS.sectionKey(section);
      const webNote = section.web === "N" ? " · 非网页注册" : "";
      const restricted = MSDS.sectionRestrictedProgrammes(section);
      const restrictionNote = restricted.length ? ` · 仅限：${restricted.join("、")}` : "";
      return `<option value="${MSDS.escapeHtml(key)}" ${String(selectedKey) === key ? "selected" : ""}>${MSDS.escapeHtml(MSDS.formatSection(section) + webNote + restrictionNote)}</option>`;
    }).join("");
  }

  function renderSelectedList() {
    const selectedCourses = programmeCourses().filter((course) => selections[course.code]);
    if (!selectedCourses.length) {
      selectedListElement.innerHTML = '<div class="empty-list"><strong>还没有课程</strong><br>回到“浏览课程”开始排课</div>';
      return;
    }

    selectedListElement.innerHTML = selectedCourses.map((course) => {
      const selected = selections[course.code];
      const split = splitFor(course);
      const primaries = MSDS.uniqueByKey(split.primaries);
      const companions = MSDS.uniqueByKey(split.companions);
      const currentPrimary = primaries.find((section) => MSDS.sectionKey(section) === String(selected.primaryCrn)) || primaries[0] || null;
      return `
        <article class="selected-course">
          <div class="selected-course-head">
            <div><a href="course.html?code=${encodeURIComponent(course.code)}">${MSDS.escapeHtml(course.code)}</a><small>${MSDS.escapeHtml(course.programme_title)}</small></div>
            <button class="selected-course-remove" type="button" data-code="${MSDS.escapeHtml(course.code)}" aria-label="移除 ${MSDS.escapeHtml(course.code)}" title="从课表移除">${MSDS.T("移除")}</button>
          </div>
          <div class="section-selects">
            ${primaries.length
              ? `<label>主课<select data-code="${MSDS.escapeHtml(course.code)}" data-kind="primary">${sectionOptions(primaries, currentPrimary ? MSDS.sectionKey(currentPrimary) : null)}</select></label>${sectionNoteHtml(currentPrimary)}`
              : `<p class="selected-course-note">${course.sections_loaded ? MSDS.escapeHtml(MSDS.t("selected.nosection")) : "班次加载中…"}</p>`}
            ${companionSelectsHtml(course, split, companions, currentPrimary)}
          </div>
        </article>`;
    }).join("");
  }

  function renderSelectedChips() {
    const selectedCourses = programmeCourses().filter((course) => selections[course.code]);
    const container = document.getElementById("selected-chips");
    if (!selectedCourses.length) {
      container.innerHTML = '<span class="selected-chips-empty">加入课程后，可点击课表块查看详情</span>';
      return;
    }
    container.innerHTML = selectedCourses.map((course) => `
      <span class="selected-chip">
        <a href="course.html?code=${encodeURIComponent(course.code)}">${MSDS.escapeHtml(course.code)}</a>
        <button type="button" data-code="${MSDS.escapeHtml(course.code)}" aria-label="移除 ${MSDS.escapeHtml(course.code)}" title="从课表移除">×</button>
      </span>`).join("");
  }

  function selectedEvents() {
    const events = [];
    programmeCourses().forEach((course, courseIndex) => {
      const selected = selections[course.code];
      if (!selected) return;
      // 同一 CRN 可能一周上多次课（如周四+周三各一次），每条记录都要单独上课表
      uniqueMeetings(course, MSDS.selectionKeys(selected)).forEach((section, index) => {
        const days = MSDS.sectionDays(section);
        if (!section.time || !days.length) return;
        const [startText, endText] = section.time.split(" - ");
        if (!minutes(endText)) return;
        events.push({
          id: `${course.code}-${MSDS.sectionKey(section)}-${section.day}-${index}`,
          course,
          section,
          start: minutes(startText),
          end: minutes(endText),
          color: COLORS[courseIndex % COLORS.length],
          // 班次不属于当前课表学期（该学期未收录班次时的参照班次）
          reference: MSDS.sectionSemester(section) !== activeSemester,
          conflict: false,
          lane: 0,
          laneCount: 1
        });
      });
    });

    const days = visibleDays();
    // 冲突检测：先按天分组，按起点排序后用扫描线算法
    // (原本是 O(n²) 的两两比较，30+ 门课时开始卡顿)
    days.forEach((day) => {
      const dayEvents = events.filter((event) => event.section.day === day);
      // 排序：起点小的在前；起点相同则结束早的在前（更可能与其他区间重叠）
      dayEvents.sort((a, b) => a.start - b.start || a.end - b.end);
      // 扫描线：用最小堆（end 升序）保存"目前还与候选区间有交集"的活跃事件
      // 当前事件与堆中所有 end > current.start 的元素都冲突
      const active = []; // {event, end} 数组，按 end 升序
      let cursor = 0;
      dayEvents.forEach((event) => {
        // 弹出已结束的事件（end <= 当前 event.start）
        while (cursor < active.length && active[cursor].end <= event.start) cursor++;
        // 堆中剩下的都是与当前事件冲突的，全部标 conflict
        for (let i = cursor; i < active.length; i++) {
          if (active[i].end > event.start && active[i].event.start < event.end) {
            event.conflict = true;
            active[i].event.conflict = true;
          }
        }
        // 把当前事件插入到堆中正确位置（按 end 升序）
        const entry = { event, end: event.end };
        let j = active.length;
        while (j > 0 && active[j - 1].end > entry.end) j--;
        active.splice(j, 0, entry);
      });
    });

    // 按 lane 分列（用于视觉堆叠）：同一天的事件按起点排序后贪心分配车道
    days.forEach((day) => {
      const dayEvents = events.filter((event) => event.section.day === day).sort((a, b) => a.start - b.start || a.end - b.end);
      const laneEnds = [];
      dayEvents.forEach((event) => {
        let lane = laneEnds.findIndex((end) => end <= event.start);
        if (lane === -1) lane = laneEnds.length;
        laneEnds[lane] = event.end;
        event.lane = lane;
      });
      const count = Math.max(1, laneEnds.length);
      dayEvents.forEach((event) => { event.laneCount = count; });
    });
    return events;
  }

  function renderTimeAxis() {
    const axis = document.getElementById("time-axis");
    const H = hourPx();
    axis.innerHTML = Array.from({ length: END_HOUR - START_HOUR + 1 }, (_, index) => {
      const hour = START_HOUR + index;
      // 首个标签（09:00）不下移，避免被表头 sticky 背景遮挡而显示不全
      const shift = index === 0 ? "0" : "-6px";
      return `<span class="time-label" style="top:${index * H}px;transform:translateY(${shift})">${String(hour).padStart(2, "0")}:00</span>`;
    }).join("");
  }

  function renderTimetable() {
    const events = selectedEvents();
    const H = hourPx();
    const columns = document.getElementById("day-columns");
    const days = visibleDays();
    renderDayHeadings(days);
    columns.innerHTML = days.map((day) => {
      const dayEvents = events.filter((event) => event.section.day === day);
      const dayMaxLane = dayEvents.reduce((max, event) => Math.max(max, event.laneCount), 1);
      const dayHasConflict = dayEvents.some((event) => event.conflict);
      const blocks = dayEvents.map((event) => {
        const top = ((event.start - START_HOUR * 60) / 60) * H;
        const height = Math.max(34, ((event.end - event.start) / 60) * H);
        const width = 100 / event.laneCount;
        const left = event.lane * width;
        const room = [event.section.building, event.section.room].filter(Boolean).join(" ");
        const recommendation = MSDS.getRecommendation(event.course);
        const tooltipTags = recommendation.tags.slice(0, 3).map((tag) => `<span class="event-tooltip-tag">${MSDS.escapeHtml(tag)}</span>`).join("");
        return `<div class="course-event ${event.conflict ? "is-conflict" : ""} ${event.reference ? "is-reference" : ""} ${event.start >= 19 * 60 ? "tooltip-up" : ""} ${["F", SUNDAY].includes(event.section.day) ? "tooltip-left" : ""}" role="button" tabindex="0"
          data-event-code="${MSDS.escapeHtml(event.course.code)}"
          aria-label="查看 ${MSDS.escapeHtml(event.course.code)} 详情：${MSDS.escapeHtml(recommendation.verdict)}"
          style="top:${top}px;height:${height}px;left:calc(${left}% + 3px);width:calc(${width}% - 6px);--event-bg:${event.color[0]};--event-accent:${event.color[1]};--event-ink:${event.color[2]}">
          <span class="event-label"><strong>${MSDS.escapeHtml(event.course.code)} · ${MSDS.escapeHtml(event.section.section)}</strong>
            ${event.reference ? `<em class="event-reference">${MSDS.escapeHtml(`${MSDS.sectionSemester(event.section)} 参考`)}</em>` : ""}
            <span>${MSDS.escapeHtml(event.section.time)}</span>
            <span>${MSDS.escapeHtml(room)}</span>
          </span>
          <span class="event-overlay" role="tooltip">
            <span class="event-overlay-content"><strong>${MSDS.escapeHtml(event.course.programme_title)}</strong><span>${MSDS.escapeHtml(MSDS.DAY_NAMES[event.section.day])} · ${MSDS.escapeHtml(event.section.time)}</span><span>${MSDS.escapeHtml(room || "地点待定")}</span><span class="event-tooltip-tags">${tooltipTags || `<span class="event-tooltip-tag">${MSDS.escapeHtml(recommendation.verdict)}</span>`}</span></span>
            <span class="event-overlay-actions"><a href="course.html?code=${encodeURIComponent(event.course.code)}" data-event-link>详情</a><button type="button" data-event-remove="${MSDS.escapeHtml(event.course.code)}">删除</button></span>
          </span>
        </div>`;
      }).join("");
      const dayClasses = ["day-column"];
      if (dayMaxLane > 1) dayClasses.push("has-stack");
      if (dayHasConflict) dayClasses.push("has-conflict");
      return `<div class="${dayClasses.join(' ')}" data-day-column="${day}" data-lane-max="${dayMaxLane}">${blocks}</div>`;
    }).join("");

    // 有些课程没有固定上课时段（如 MSVC 的 CAI6001/CAI6003 这类跨学期课程，
    // 以及 AIMS 快照里暂无班次的跨院系选修课）。它们可以加入并计入学分，但排不进课表，
    // 需要和“还没加课”区分开，否则课表会误报成空的。
    const scheduled = new Set(events.map((event) => event.course.code));
    const unscheduled = programmeCourses().filter((course) => course.sections_loaded && selections[course.code] && !scheduled.has(course.code));
    const unscheduledCodes = unscheduled.map((course) => course.code).join(MSDS.getStoredLang() === "en" ? ", " : "、");
    document.getElementById("empty-timetable").hidden = scheduled.size > 0 || unscheduled.length > 0;
    const unscheduledEmpty = document.getElementById("unscheduled-timetable");
    if (unscheduledEmpty) {
      unscheduledEmpty.hidden = events.length > 0 || !unscheduled.length;
      const codes = document.getElementById("unscheduled-empty-codes");
      if (codes) codes.textContent = unscheduledCodes;
    }
    // 课表里已经有别的课时，改用底部提示，避免遮住课表内容
    const unscheduledNote = document.getElementById("unscheduled-note");
    if (unscheduledNote) {
      unscheduledNote.hidden = !events.length || !unscheduled.length;
      unscheduledNote.textContent = unscheduled.length ? MSDS.t("timetable.unscheduled.note") + unscheduledCodes : "";
    }
    const conflicts = events.filter((event) => event.conflict);
    const status = document.getElementById("conflict-status");
    if (conflicts.length) {
      status.className = "conflict-status has-conflict";
      // 按天聚合冲突对，输出「周一 19:00-20:50：CS5292 与 CS6480」之类明细
      const summary = summarizeConflicts(events);
      status.textContent = `${new Set(conflicts.map((event) => event.course.code)).size} 门课程冲突`;
      status.title = summary;
      renderConflictDetailList(summary);
    } else {
      status.className = "conflict-status is-clear";
      status.textContent = "暂无冲突";
      status.title = "";
      renderConflictDetailList("");
    }
  }

  // 课表表头：周一到周日都写在 index.html 里，周日用不到时隐藏；
  // 列数随“是否有周日班次”变化，网格列统一在这里用内联样式指定
  function renderDayHeadings(days) {
    const timetable = document.getElementById("timetable");
    const columns = document.getElementById("day-columns");
    if (!timetable?.style || !columns?.style) return;
    // 七列（含周日）时列再窄一些，1366 宽下仍不需要横向滚动
    const minWidth = days.length > DAYS.length ? 92 : 104;
    const template = `repeat(${days.length}, minmax(${minWidth}px, 1fr))`;
    timetable.style.gridTemplateColumns = `60px ${template}`;
    timetable.style.minWidth = `${60 + days.length * minWidth}px`;
    columns.style.gridColumn = `2 / ${days.length + 1}`;
    columns.style.gridTemplateColumns = template;
    document.querySelectorAll(".day-heading").forEach((heading) => {
      const index = days.indexOf(heading.dataset.day);
      heading.hidden = index < 0;
      heading.style.gridColumn = index < 0 ? "" : String(index + 2);
    });
  }

  // 把冲突按（day, 时间区间）分组，输出易读的明细，例：
  // "周一 19:00 - 20:50：CS5292、CS6480"
  function summarizeConflicts(events) {
    // key = day|start-end；value = course codes
    const groups = new Map();
    events.forEach((event) => {
      if (!event.conflict) return;
      const day = MSDS.DAY_NAMES[event.section.day] || event.section.day;
      const start = event.section.time.split(" - ")[0];
      const end = event.section.time.split(" - ")[1];
      const key = `${day}|${start}-${end}`;
      if (!groups.has(key)) groups.set(key, { day, start, end, codes: new Set() });
      groups.get(key).codes.add(event.course.code);
    });
    const lines = [];
    groups.forEach((g) => {
      if (g.codes.size > 1) {
        lines.push(`${g.day} ${g.start} - ${g.end}：${[...g.codes].join("、")}`);
      }
    });
    return lines.join("\n");
  }

  // 渲染冲突明细列表（独立 DOM 节点，紧跟在状态徽章后）
  function renderConflictDetailList(summary) {
    const host = document.getElementById("conflict-detail");
    if (!host) return;
    if (!summary) { host.hidden = true; host.innerHTML = ""; return; }
    const lines = summary.split("\n");
    host.hidden = false;
    host.innerHTML =
      '<ul class="conflict-detail-list">' +
      lines.map((line) => `<li>${MSDS.escapeHtml(line)}</li>`).join("") +
      "</ul>";
  }

  function updateSummary() {
    const selectedCourses = programmeCourses().filter((course) => selections[course.code]);
    const coreCourses = selectedCourses.filter((course) => requirementTypeOf(course) === "core");
    const electiveCourses = selectedCourses.filter((course) => requirementTypeOf(course) === "elective");
    const sumCredits = (items) => items.reduce((sum, course) => sum + Number(course.credits || 0), 0);

    document.getElementById("core-count").textContent = coreCourses.length;
    document.getElementById("core-credit-count").textContent = sumCredits(coreCourses);
    document.getElementById("elective-count").textContent = electiveCourses.length;
    document.getElementById("elective-credit-count").textContent = sumCredits(electiveCourses);
    document.getElementById("selected-count").textContent = selectedCourses.length;
    document.getElementById("selected-tab-count").textContent = selectedCourses.length;
    document.getElementById("credit-count").textContent = sumCredits(selectedCourses);

    updateElectiveGroupSummary(electiveCourses, sumCredits);
  }

  // 展示 Group I / Group II 等选修分组的学分进度（如有配置），提示是否满足下限/上限
  function updateElectiveGroupSummary(electiveCourses, sumCredits) {
    const container = document.getElementById("elective-group-summary");
    if (!container) return;
    const programme = currentProgramme();
    const groups = programme?.requirement_credit_units?.elective_groups;
    if (!Array.isArray(groups) || !groups.length) {
      container.hidden = true;
      container.innerHTML = "";
      return;
    }
    container.hidden = false;
    const lang = MSDS.getStoredLang();
    container.innerHTML = groups.map((group) => {
      const groupCourses = electiveCourses.filter((course) => MSDS.getElectiveGroup(course, activeProgramme) === group.key);
      const credits = sumCredits(groupCourses);
      const belowMin = group.min_credits != null && credits < group.min_credits;
      const aboveMax = group.max_credits != null && credits > group.max_credits;
      const label = lang === "en" ? group.label_en : group.label_zh;
      const requirementText = lang === "en"
        ? (group.min_credits != null ? `min ${group.min_credits} credits` : `max ${group.max_credits} credits`)
        : (group.min_credits != null ? `至少 ${group.min_credits} 学分` : `至多 ${group.max_credits} 学分`);
      const selectedText = lang === "en" ? `${credits} credits selected` : `已选 ${credits} 学分`;
      return `<span class="elective-group-item ${belowMin || aboveMax ? "is-warn" : ""}">${MSDS.escapeHtml(label)}: ${selectedText} (${requirementText})</span>`;
    }).join("");
  }

  function renderAll() {
    MSDS.saveSelections(selections, activeProgramme, activeSemester);
    renderCourseList();
    renderSelectedList();
    renderSelectedChips();
    renderTimetable();
    updateSummary();
    renderLoadingStatus();
  }

  function renderLoadingStatus() {
    const pending = programmeCourses().some((course) => !course.sections_loaded || !course.reviews_loaded);
    const status = document.getElementById("course-loading-status");
    if (status) {
      status.hidden = !pending && !programmeLoadError;
      const html = programmeLoadError
        ? '部分课程信息加载失败，已加载的课程仍可使用。<button type="button" id="retry-course-loading">重试</button>'
        : "课程目录已就绪，正在加载当前专业的班次与评价…";
      // 加载过程中会频繁重绘，文案没变就不重建节点
      if (status.innerHTML !== html) {
        status.innerHTML = html;
        status.querySelector("button")?.addEventListener("click", loadCurrentProgramme);
      }
    }
    const selectedPending = programmeCourses().some((course) => selections[course.code] && !course.sections_loaded);
    document.getElementById("export-pdf").disabled = selectedPending;
    if (selectedPending) {
      document.getElementById("empty-timetable").hidden = true;
      const conflictStatus = document.getElementById("conflict-status");
      conflictStatus.className = "conflict-status";
      conflictStatus.textContent = "正在加载已选课程的班次…";
    }
  }

  async function loadCurrentProgramme() {
    const loadId = ++programmeLoadId;
    programmeLoadError = "";
    const targetCodes = [...new Set([...Object.keys(selections), ...programmeCourses().map((course) => course.code)])];
    const needsLoad = targetCodes.some((code) => {
      const c = courseByCode(code);
      return c && (!c.sections_loaded || !c.reviews_loaded);
    });
    if (!needsLoad) {
      renderLoadingStatus();
      return;
    }
    renderLoadingStatus();
    let repaint;
    const onProgress = () => {
      if (repaint) return;
      repaint = setTimeout(() => {
        repaint = null;
        if (loadId === programmeLoadId) renderAll();
      }, 120);
    };
    try {
      await MSDS.loadCourseDetails(targetCodes, { onProgress, programme: activeProgramme });
    } catch (error) {
      if (loadId !== programmeLoadId) return;
      programmeLoadError = error.message;
    }
    clearTimeout(repaint);
    if (loadId === programmeLoadId) {
      repairSelections();
      renderAll();
    }
  }

  // 已保存的班次在数据里找不到（如 CRN 更正后）时退回默认班次，避免课程悄悄掉进“未排入课表”
  function repairSelections() {
    programmeCourses().forEach((course) => {
      const saved = selections[course.code];
      if (!saved || !course.sections_loaded) return;
      const primaries = MSDS.uniqueByKey(splitFor(course).primaries);
      if (primaries.length && !primaries.some((section) => MSDS.sectionKey(section) === String(saved.primaryCrn))) {
        selections[course.code] = selectionForPrimary(course);
      }
    });
  }

  function applyDefaultSelections() {
    // 不再自动安排必修课/默认课程到课表。
    // 同学可能需要调整必修课时间，因此默认课表保持为空，由用户自行选择。
    const hasStored = Object.keys(selections).length > 0;
    if (hasStored) return;
    selections = {};
    MSDS.saveSelections(selections, activeProgramme, activeSemester);
  }

  // 切换课表学期（SemA / SemB / Summer），各自独立保存课表
  function switchSemester(semester) {
    if (semester === activeSemester) return;
    activeSemester = semester;
    // 学期切换时同步选课列表过滤，使 Summer 等学期形成独立的选课块
    activeSemesterFilter = semester;
    if (typeof MSDS.saveSemester === "function") MSDS.saveSemester(semester);
    reloadSelections();
    applyDefaultSelections();
    renderProgrammeStats();
    renderAll();
    updateSemesterSwitchUI();
    MSDS.showToast(`已切换到 ${semester} 课表`);
  }

  function updateSemesterSwitchUI() {
    document.querySelectorAll("[data-semester-switch]").forEach((button) => {
      const active = button.dataset.semesterSwitch === activeSemester;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", String(active));
    });
    const label = document.getElementById("semester-summary-name");
    if (label) label.textContent = activeSemester;
    const summary = document.getElementById("programme-summary-name");
    if (summary) summary.textContent = `${currentProgramme().name_zh} · ${activeSemester}`;
  }

  // 以某个主课班次为准的选择：导修/实验班取同后缀的班次（C61 → L61），
  // 第一族写在 tutorialCrn（兼容旧存储），其余班族放 extraCrns
  function selectionForPrimary(course, primaryCrn) {
    const primaries = MSDS.uniqueByKey(splitFor(course).primaries);
    const primary = primaries.find((section) => MSDS.sectionKey(section) === String(primaryCrn)) || primaries[0] || null;
    const keys = Object.values(MSDS.pickCompanions(primary, MSDS.uniqueByKey(splitFor(course).companions)))
      .filter(Boolean).map((section) => MSDS.sectionKey(section));
    return {
      primaryCrn: primary ? MSDS.sectionKey(primary) : null,
      tutorialCrn: keys[0] || null,
      extraCrns: keys.slice(1)
    };
  }

  // 修改某一族配套班的选择（族序与 split.families 一致）
  function setCompanion(selection, families, family, value) {
    const keys = families.map((name, index) => (index === 0 ? selection.tutorialCrn : (selection.extraCrns || [])[index - 1]));
    keys[families.indexOf(family)] = value || null;
    selection.tutorialCrn = keys[0] || null;
    selection.extraCrns = keys.slice(1);
  }

  function toggleCourse(code, primaryCrn) {
    const course = courseByCode(code);
    if (!course) return;
    if (selections[code]) {
      delete selections[code];
      MSDS.showToast(`已移除 ${code}`);
    } else {
      if (!course.sections_loaded) {
        MSDS.showToast("班次仍在加载，请稍后重试");
        return;
      }
      // 学期隔离：a 学期的课不能在 b 学期选上
      if (!MSDS.courseOfferedInSemester(course, activeSemester)) {
        const terms = MSDS.courseTerms(course);
        MSDS.showToast(`该课程在 ${terms.join(" / ") || "其他"} 学期开设，请切换到对应学期`);
        return;
      }
      selections[code] = selectionForPrimary(course, primaryCrn);
      MSDS.showToast(`已加入 ${code}`);
    }
    renderAll();
  }

  function switchCollege(key) {
    if (key === activeCollege) return;
    activeCollege = key;
    renderProgrammePills();
    // 尚未收录课程的学院：不改动已存的项目选择，展示筹备中占位
    if (!collegeHasProgrammes()) {
      renderProgrammeStats();
      updateCollegeEmptyState();
      const college = colleges().find((item) => item.key === key);
      MSDS.showToast(MSDS.getStoredLang() === "en"
        ? `${college ? college.name_en : key}: programme data coming soon`
        : `已切换至${college ? college.name_zh : key}（硕士项目数据筹备中）`);
      return;
    }
    const depts = departments();
    activeDepartment = depts.length ? depts[0].key : "";
    const progs = departmentProgrammes();
    if (progs.length && !progs.some((p) => p.code === activeProgramme)) {
      const first = progs.find((p) => p.data_ready !== false);
      if (first) activeProgramme = first.code;
    }
    MSDS.saveProgramme(activeProgramme);
    refreshAfterProgrammeChange();
  }

  function switchDepartment(key) {
    if (key === activeDepartment) return;
    activeDepartment = key;
    const progs = departmentProgrammes();
    if (progs.length && !progs.some((p) => p.code === activeProgramme)) {
      const first = progs.find((p) => p.data_ready !== false);
      if (first) activeProgramme = first.code;
    }
    MSDS.saveProgramme(activeProgramme);
    renderProgrammePills();
    refreshAfterProgrammeChange();
  }

  // 学院暂无项目时的占位状态：隐藏选课面板与课表，显示筹备提示
  function updateCollegeEmptyState() {
    const empty = !collegeHasProgrammes();
    document.querySelector(".course-sidebar").hidden = empty;
    document.querySelector(".timetable-panel").hidden = empty;
    document.querySelector(".planner-shell").classList.toggle("is-college-empty", empty);
    const placeholder = document.getElementById("college-empty");
    if (placeholder) placeholder.hidden = !empty;
    const hint = document.getElementById("programme-bar-hint");
    if (empty && hint) {
      const college = colleges().find((item) => item.key === activeCollege);
      hint.textContent = college
        ? `${college.name_zh}（${college.name_en}）· 硕士项目数据筹备中`
        : "硕士项目数据筹备中";
    }
  }

  function refreshAfterProgrammeChange() {
    reloadSelections();
    applyDefaultSelections();
    renderProgrammeStats();
    renderAll();
    updateCollegeEmptyState();
    loadCurrentProgramme();
    MSDS.showToast(`已切换至 ${currentProgramme().name_zh}`);
  }

  // ==================== 课表导出为图片型 PDF ====================
  // 用 Canvas 按周课表网格绘制当前学期课表，导出单页图片型 PDF（无第三方依赖）
  async function exportTimetableAsPdf() {
    const events = selectedEvents();
    if (!events.length) {
      MSDS.showToast("当前学期还没有加入课程，无法导出 PDF");
      return;
    }

    const canvas = document.createElement("canvas");
    const scale = 2;
    const colWidth = 200;
    const hourHeight = 92;
    const headerHeight = 110;
    const titleHeight = 78;
    const timeColWidth = 72;
    const gridBottom = titleHeight + headerHeight + (END_HOUR - START_HOUR) * hourHeight;
    const canvasHeight = gridBottom + 32;
    const days = visibleDays();
    const canvasWidth = Math.ceil((timeColWidth + days.length * colWidth) / 10) * 10;
    canvas.width = canvasWidth * scale;
    canvas.height = canvasHeight * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);

    // 背景
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    // 标题区
    ctx.fillStyle = "#2B2822";
    ctx.font = "700 26px 'Source Serif 4','Noto Serif SC',serif";
    ctx.textBaseline = "middle";
    const progName = currentProgramme().name_zh || currentProgramme().name_en;
    ctx.fillText(`CityU 课表 · ${progName}（${activeSemester}）`, 24, 34);
    ctx.font = "400 15px 'Inter','Noto Sans SC',sans-serif";
    ctx.fillStyle = "#6E6A5F";
    ctx.fillText(`Programme: ${activeProgramme} · Semester: ${activeSemester} · ${new Date().toLocaleDateString("zh-CN")}`, 24, 62);

    const gridTop = titleHeight;
    // 表头
    ctx.fillStyle = "#F5F3ED";
    ctx.fillRect(0, gridTop, canvasWidth, headerHeight);
    ctx.fillStyle = "#2B2822";
    ctx.font = "700 17px 'Inter','Noto Sans SC',sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("GMT+8", timeColWidth / 2, gridTop + headerHeight / 2);
    days.forEach((day, index) => {
      const x = timeColWidth + index * colWidth;
      ctx.fillStyle = "#FAF9F5";
      ctx.fillRect(x, gridTop, colWidth, headerHeight);
      ctx.fillStyle = "#2B2822";
      ctx.textAlign = "center";
      ctx.font = "700 18px 'Inter','Noto Sans SC',sans-serif";
      ctx.fillText(MSDS.DAY_NAMES[day], x + colWidth / 2, gridTop + 32);
      ctx.font = "500 13px 'Inter',sans-serif";
      ctx.fillStyle = "#9A958A";
      ctx.fillText(day, x + colWidth / 2, gridTop + 58);
      ctx.textAlign = "left";
    });

    // 时间轴与网格线
    for (let hour = START_HOUR; hour <= END_HOUR; hour++) {
      const y = gridTop + headerHeight + (hour - START_HOUR) * hourHeight;
      ctx.strokeStyle = "#EAE7DE";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(canvasWidth, y);
      ctx.stroke();
      ctx.fillStyle = "#6E6A5F";
      ctx.font = "500 12px 'Inter',sans-serif";
      ctx.fillText(`${String(hour).padStart(2, "0")}:00`, 8, y + 16);
    }
    days.forEach((day, index) => {
      const x = timeColWidth + index * colWidth;
      ctx.strokeStyle = "#EAE7DE";
      ctx.beginPath();
      ctx.moveTo(x, gridTop + headerHeight);
      ctx.lineTo(x, gridBottom);
      ctx.stroke();
    });

    // 课程块
    events.forEach((event) => {
      const dayIndex = days.indexOf(event.section.day);
      if (dayIndex < 0) return;
      const x = timeColWidth + dayIndex * colWidth + event.lane * (colWidth / event.laneCount);
      const y = gridTop + headerHeight + ((event.start - START_HOUR * 60) / 60) * hourHeight;
      const height = Math.max(26, ((event.end - event.start) / 60) * hourHeight);
      const width = colWidth / event.laneCount;
      ctx.fillStyle = event.color[0];
      ctx.fillRect(x + 2, y + 2, width - 4, height - 4);
      ctx.fillStyle = event.color[2];
      ctx.font = "700 13px 'Inter',sans-serif";
      ctx.fillText(`${event.course.code} · ${event.section.section}${event.reference ? ` (${MSDS.sectionSemester(event.section)} ref.)` : ""}`, x + 8, y + 16);
      ctx.font = "500 11px 'Inter',sans-serif";
      ctx.fillText(event.section.time, x + 8, y + 33);
      const room = [event.section.building, event.section.room].filter(Boolean).join(" ");
      if (room) ctx.fillText(room, x + 8, y + 50);
    });

    // 转 JPEG → 手写最小 PDF（单页图片型）
    const jpegDataUrl = canvas.toDataURL("image/jpeg", 0.92);
    const jpegBase64 = jpegDataUrl.split(",")[1];
    // 注意：canvas 经 ctx.scale(scale,scale) 绘制后，位图像素尺寸是 canvas.width × canvas.height（已乘 scale），
    // 必须传入物理尺寸，否则 PDF 中 /Width //Height 与 JPEG 实际采样点数不符，阅读器会渲染成灰屏/空白。
    const pdfBytes = jpegImageToPdf(jpegBase64, canvas.width, canvas.height);

    const blob = new Blob([pdfBytes], { type: "application/pdf" });
    const fileName = `cityu-timetable-${activeProgramme}-${activeSemester}-${new Date().toISOString().slice(0, 10)}.pdf`;
    if (window.matchMedia("(pointer: coarse)").matches && navigator.share) {
      const file = new File([blob], fileName, { type: "application/pdf" });
      if (navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: "CityU 课表 PDF" });
          MSDS.showToast("已导出课表 PDF（图片型）");
          return;
        } catch (error) {
          if (error.name === "AbortError") return;
        }
      }
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    MSDS.showToast("已导出课表 PDF（图片型）");
  }

  // 将 JPEG 图片（base64）打包为单页 PDF（PDF 1.4 最小结构，DCTDecode 内嵌图片）
  function jpegImageToPdf(jpegBase64, widthPx, heightPx) {
    const binary = atob(jpegBase64);
    const imgData = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) imgData[i] = binary.charCodeAt(i);

    const wPt = 595; // A4 宽（pt）
    const hPt = Math.round(wPt * (heightPx / widthPx));

    // 兼容无 TextEncoder 的环境：用 charCodeAt 逐字节编码
    const enc = (s) => {
      const bytes = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
      return bytes;
    };
    const content = `q ${wPt} 0 0 ${hPt} 0 0 cm /Im0 Do Q`;

    // 对象：1 Catalog, 2 Pages, 3 Page, 4 Contents, 5 Image
    const objects = [];
    objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
    objects[2] = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
    objects[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wPt} ${hPt}] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`;
    objects[4] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
    objects[5] = `<< /Type /XObject /Subtype /Image /Width ${widthPx} /Height ${heightPx} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${imgData.length} >>\nstream\n`;

    let pdf = new Uint8Array(1024 + imgData.length + 2048);
    let pos = 0;
    const offsets = [];

    function write(bytes) {
      if (pos + bytes.length > pdf.length) {
        const bigger = new Uint8Array(Math.max(pdf.length * 2, pos + bytes.length + 4096));
        bigger.set(pdf);
        pdf = bigger;
      }
      pdf.set(bytes, pos);
      pos += bytes.length;
    }

    write(enc("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n"));
    for (let i = 1; i <= 5; i++) {
      offsets[i] = pos;
      write(enc(`${i} 0 obj\n`));
      write(enc(objects[i]));
      if (i === 5) {
        write(imgData);
        write(enc("\nendstream"));
      }
      write(enc("\nendobj\n"));
    }
    const xrefPos = pos;
    write(enc("xref\n0 6\n0000000000 65535 f \n"));
    for (let i = 1; i <= 5; i++) {
      write(enc(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`));
    }
    write(enc(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`));
    return pdf.slice(0, pos);
  }

  function switchProgramme(code) {
    if (code === activeProgramme) return;
    const programme = programmes.find((p) => p.code === code);
    if (!programme || !programmeAvailable(programme)) {
      programmeSelect?.setValue(activeProgramme);
      MSDS.showToast("该项目的课程数据待补充");
      return;
    }
    activeProgramme = code;
    MSDS.saveProgramme(code);
    reloadSelections();
    applyDefaultSelections();
    renderProgrammePills();
    renderProgrammeStats();
    renderAll();
    loadCurrentProgramme();
    MSDS.showToast(`已切换至 ${currentProgramme().name_zh}`);
  }

  function bindEvents() {
    let searchDebounceTimer = null;
    document.getElementById("course-search").addEventListener("input", (event) => {
      searchTerm = event.target.value.trim();
      clearTimeout(searchDebounceTimer);
      if (!searchTerm) {
        renderCourseList();
        return;
      }
      searchDebounceTimer = setTimeout(renderCourseList, 120);
    });

    document.querySelector(".filter-row")?.addEventListener("click", (event) => {
      const button = event.target.closest(".filter-pill");
      if (!button) return;
      activeFilter = button.dataset.filter;
      document.querySelectorAll(".filter-pill").forEach((item) => item.classList.toggle("active", item === button));
      renderCourseList();
    });

    document.querySelector(".day-filter-row")?.addEventListener("click", (event) => {
      const button = event.target.closest(".day-filter-pill");
      if (!button) return;
      activeDay = button.dataset.dayFilter;
      document.querySelectorAll(".day-filter-pill").forEach((item) => item.classList.toggle("active", item === button));
      renderCourseList();
    });

    document.getElementById("term-filter-row")?.addEventListener("click", (event) => {
      const button = event.target.closest(".term-filter-pill");
      if (!button) return;
      const term = button.dataset.termFilter;
      // 点具体学期就是想排那个学期的课：课表一并切过去，
      // 否则会出现“列表筛的是 SemB、课表停在 Sem A”，加课被学期隔离拦下
      if (term !== "all" && term !== activeSemester) {
        switchSemester(term);
        return;
      }
      activeSemesterFilter = term;
      document.querySelectorAll("#term-filter-row .term-filter-pill").forEach((item) => item.classList.toggle("active", item === button));
      renderCourseList();
    });

    document.querySelectorAll(".segment").forEach((button) => {
      button.addEventListener("click", () => {
        const selectedPanel = button.dataset.panel;
        document.querySelectorAll(".segment").forEach((item) => {
          const active = item === button;
          item.classList.toggle("active", active);
          item.setAttribute("aria-selected", String(active));
        });
        document.getElementById("browse-panel").hidden = selectedPanel !== "browse";
        document.getElementById("selected-panel").hidden = selectedPanel !== "selected";
      });
    });

    listElement.addEventListener("click", (event) => {
      const button = event.target.closest("button.add-course[data-code]");
      if (!button) return;
      toggleCourse(button.dataset.code, button.closest(".course-row")?.querySelector("[data-quick-section]")?.value);
    });

    listElement.addEventListener("change", (event) => {
      const select = event.target.closest("[data-quick-section], [data-quick-tutorial]");
      if (!select) return;
      const code = select.dataset.code || select.dataset.quickSection;
      if (!selections[code]) return;
      const course = courseByCode(code);
      if (!course) return;
      if (select.hasAttribute("data-quick-section")) {
        selections[course.code] = selectionForPrimary(course, select.value);
      } else {
        setCompanion(selections[course.code], splitFor(course).families, select.dataset.family, select.value);
      }
      renderAll();
      MSDS.showToast(`已切换 ${course.code} 班次`);
    });

    selectedListElement.addEventListener("change", (event) => {
      const select = event.target.closest("select[data-code]");
      if (!select) return;
      const code = select.dataset.code;
      const course = courseByCode(code);
      if (!course || !selections[code]) return;
      if (select.dataset.kind === "primary") {
        selections[code] = selectionForPrimary(course, select.value);
      } else {
        setCompanion(selections[code], splitFor(course).families, select.dataset.family, select.value);
      }
      renderAll();
    });

    // “已选”面板和课表上方的课程标签都带移除按钮，不必回到浏览列表找 ✓
    selectedListElement.addEventListener("click", (event) => {
      const button = event.target.closest("button.selected-course-remove[data-code]");
      if (button) toggleCourse(button.dataset.code);
    });

    document.getElementById("selected-chips").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-code]");
      if (button) toggleCourse(button.dataset.code);
    });

    document.getElementById("day-columns").addEventListener("click", (event) => {
      const removeButton = event.target.closest("[data-event-remove]");
      if (removeButton) {
        event.stopPropagation();
        toggleCourse(removeButton.dataset.eventRemove);
        return;
      }
      if (event.target.closest("[data-event-link]")) return;
      const block = event.target.closest("[data-event-code]");
      if (block) window.location.href = `course.html?code=${encodeURIComponent(block.dataset.eventCode)}`;
    });

    document.getElementById("day-columns").addEventListener("keydown", (event) => {
      const block = event.target.closest("[data-event-code]");
      if (!block || (event.key !== "Enter" && event.key !== " ")) return;
      if (event.target.closest("[data-event-remove]") || event.target.closest("[data-event-link]")) return;
      event.preventDefault();
      window.location.href = `course.html?code=${encodeURIComponent(block.dataset.eventCode)}`;
    });

    // 清空不可恢复，用两步确认：第一次点击进入“再点一次确认”，几秒内再点才真正清空。
    // 不用原生 confirm：部分内嵌浏览器会拦截原生对话框，导致永远清不掉。
    clearButton.addEventListener("click", () => {
      if (!Object.keys(selections).length) {
        disarmClear();
        MSDS.showToast(MSDS.t("planner.clearEmpty"));
        return;
      }
      if (!clearArmedTimer) {
        clearButton.textContent = MSDS.t("planner.clearConfirm");
        clearArmedTimer = setTimeout(disarmClear, 8000);
        return;
      }
      disarmClear();
      selections = {};
      renderAll();
      MSDS.showToast("课表已清空");
    });

    document.querySelectorAll("[data-semester-switch]").forEach((button) => {
      button.addEventListener("click", () => switchSemester(button.dataset.semesterSwitch));
    });

    document.getElementById("export-pdf").addEventListener("click", exportTimetableAsPdf);

    // 响应式断点切换（手机旋转、拖动窗口）会改变 --hour-height，事件块位置需要重算
    let lastHourPx = hourPx();
    window.addEventListener("resize", () => {
      const now = hourPx();
      if (now === lastHourPx) return;
      lastHourPx = now;
      renderTimeAxis();
      renderTimetable();
      renderLoadingStatus();
    });
  }

  function initializePlanner() {
    MSDS.loadCourseData().then((loadedData) => {
      data = loadedData;
      courses = data.courses;
      programmes = MSDS.getProgrammes(data);
      reloadSelections();
      // 默认展开当前项目所在的学院与院系，避免级联行初始为空
      const startingProgramme = currentProgramme();
      activeCollege = startingProgramme.college_en || "College of Computing";
      activeDepartment = startingProgramme.department_en || startingProgramme.department || "Department";
      renderProgrammePills();
      renderProgrammeStats();
      renderTimeAxis();
      bindEvents();
      applyDefaultSelections();
      updateSemesterSwitchUI();
      renderAll();
      updateCollegeEmptyState();
      loadCurrentProgramme();
    }).catch((error) => {
      const status = document.getElementById("course-loading-status");
      status.hidden = false;
      status.innerHTML = '课程目录加载失败，请检查网络。<button type="button">重试</button>';
      status.querySelector("button")?.addEventListener("click", initializePlanner);
      listElement.innerHTML = `<div class="empty-list">${MSDS.escapeHtml(error.message)}</div>`;
    });
  }
  initializePlanner();
})();

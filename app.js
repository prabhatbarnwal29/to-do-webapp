(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     Constants & state
     ------------------------------------------------------------------------ */

  var KEYS = {
    tasks: 'tidy.tasks.v1',
    prefs: 'tidy.prefs.v1',
    theme: 'tidy.theme'
  };

  var SORTS = ['manual', 'added', 'due', 'priority'];
  var FILTERS = ['all', 'active', 'completed', 'category'];
  var PRIORITIES = ['low', 'medium', 'high'];
  var PRIORITY_RANK = { low: 1, medium: 2, high: 3 };
  var PRIORITY_LABEL = { low: 'Low', medium: 'Medium', high: 'High' };
  var SORT_LABEL = {
    manual: 'Manual order',
    added: 'Date added',
    due: 'Due date',
    priority: 'Priority'
  };
  var MAX_TITLE = 160;
  var MAX_CATEGORY = 30;
  var UNDO_MS = 8000;
  var DRAG_THRESHOLD = 5;
  /* List controls that captureListFocus() can identify after a drag re-render. */
  var LIST_FOCUS_SELECTORS = [
    '.task-check', '.move-up', '.move-down', '.edit-btn', '.delete-btn',
    '#edit-title', '#edit-due', '#edit-priority', '#edit-category', '.edit-cancel', '.edit-save'
  ];

  var UNAVAILABLE_READ = 'Storage is unavailable in this browser, so tasks and settings will only last for this visit.';
  var UNAVAILABLE_WRITE = 'Your browser blocked saving changes, so tasks and settings will only last for this visit.';
  var CORRUPT_TASKS = "Saved tasks couldn't be read, so we started with an empty list.";
  var PARTIAL_TASKS = 'Some saved tasks were damaged and had to be skipped.';
  var CORRUPT_PREFS = "Saved settings couldn't be read, so we're using the defaults.";

  var state = {
    tasks: [],
    theme: 'light',
    sort: 'manual',
    filter: 'all',
    categoryFilter: '',
    search: '',
    editingId: null
  };

  var els = {};
  var ringCircumference = 251.327;
  var storageUsable = true;
  var noticeMessages = [];
  var editDraft = null;
  var pendingUndo = null;
  var undoTimer = 0;
  var announceTimer = 0;
  var searchAnnounceTimer = 0;
  var explicitThemeSaved = false;
  var systemThemeMedia = null;
  var drag = null;

  /* ------------------------------------------------------------------------
     Small utilities
     ------------------------------------------------------------------------ */

  function $(id) {
    return document.getElementById(id);
  }

  function makeId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
    } catch (error) { /* fall through to the manual id */ }
    return 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function truncate(text, max) {
    if (text.length <= max) return text;
    return text.slice(0, max - 1).trimEnd() + '…';
  }

  function plural(count, singular, pluralForm) {
    return count === 1 ? singular : pluralForm;
  }

  function prefersReducedMotion() {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch (error) {
      return false;
    }
  }

  function isEditableTarget(target) {
    return target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'));
  }

  /* ------------------------------------------------------------------------
     Dates
     ------------------------------------------------------------------------ */

  function parseDateParts(value) {
    if (typeof value !== 'string') return null;
    var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return null;
    var year = Number(match[1]);
    var month = Number(match[2]);
    var day = Number(match[3]);
    var date = new Date(year, month - 1, day);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
      return null;
    }
    return { year: year, month: month, day: day, date: date };
  }

  function validDateString(value) {
    return parseDateParts(value) ? value : '';
  }

  function dayNumber(year, month, day) {
    return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
  }

  function formatTodayLabel() {
    try {
      return new Intl.DateTimeFormat(undefined, {
        weekday: 'long',
        day: 'numeric',
        month: 'long'
      }).format(new Date());
    } catch (error) {
      return new Date().toDateString();
    }
  }

  function getDueInfo(dueDate, completed) {
    var parts = parseDateParts(dueDate);
    if (!parts) return null;

    var now = new Date();
    var todayIndex = dayNumber(now.getFullYear(), now.getMonth() + 1, now.getDate());
    var dueIndex = dayNumber(parts.year, parts.month, parts.day);
    var diff = dueIndex - todayIndex;
    var sameYear = parts.year === now.getFullYear();
    var label;
    var status = '';

    if (diff === 0) {
      label = 'Today';
    } else if (diff === 1) {
      label = 'Tomorrow';
    } else if (diff === -1) {
      label = 'Yesterday';
    } else {
      try {
        var shortOptions = { weekday: 'short', month: 'short', day: 'numeric' };
        if (!sameYear) shortOptions.year = 'numeric';
        label = new Intl.DateTimeFormat(undefined, shortOptions).format(parts.date);
      } catch (error) {
        label = parts.date.toDateString();
      }
    }

    if (!completed && diff < 0) {
      status = 'overdue';
      label = 'Overdue · ' + label;
    } else if (!completed && diff <= 1) {
      status = 'soon';
    }

    var full;
    try {
      full = new Intl.DateTimeFormat(undefined, {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      }).format(parts.date);
    } catch (error) {
      full = parts.date.toDateString();
    }

    return { label: label, status: status, full: full };
  }

  /* ------------------------------------------------------------------------
     Storage
     ------------------------------------------------------------------------ */

  function addNotice(message) {
    if (!message || noticeMessages.indexOf(message) !== -1) return;
    noticeMessages.push(message);
    if (!els.storageNotice || !els.noticeText) return;
    els.noticeText.textContent = noticeMessages.join(' ');
    els.storageNotice.hidden = false;
  }

  function dismissNotice() {
    noticeMessages = [];
    els.storageNotice.hidden = true;
  }

  function readKey(key) {
    if (!storageUsable) return { ok: false, value: null };
    try {
      return { ok: true, value: window.localStorage.getItem(key) };
    } catch (error) {
      storageUsable = false;
      addNotice(UNAVAILABLE_READ);
      return { ok: false, value: null };
    }
  }

  function writeKey(key, value) {
    if (!storageUsable) return false;
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch (error) {
      storageUsable = false;
      addNotice(UNAVAILABLE_WRITE);
      return false;
    }
  }

  function prefsPayload() {
    return {
      sort: state.sort,
      filter: state.filter,
      categoryFilter: state.filter === 'category' ? state.categoryFilter : ''
    };
  }

  function savePrefs() {
    writeKey(KEYS.prefs, JSON.stringify(prefsPayload()));
  }

  function saveTasks() {
    writeKey(KEYS.tasks, JSON.stringify(state.tasks));
  }

  function readStoredThemeValue() {
    var result = readKey(KEYS.theme);
    if (result.ok && (result.value === 'dark' || result.value === 'light')) {
      return result.value;
    }
    return null;
  }

  function loadPreferences() {
    var result = readKey(KEYS.prefs);
    if (!result.ok || result.value === null) return;

    var data;
    try {
      data = JSON.parse(result.value);
    } catch (error) {
      addNotice(CORRUPT_PREFS);
      savePrefs();
      return;
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      addNotice(CORRUPT_PREFS);
      savePrefs();
      return;
    }

    var changed = false;

    if (SORTS.indexOf(data.sort) !== -1) {
      state.sort = data.sort;
    } else if (data.sort !== undefined) {
      changed = true;
    }

    if (FILTERS.indexOf(data.filter) !== -1) {
      if (data.filter === 'category') {
        var category = cleanCategory(data.categoryFilter);
        if (category) {
          state.filter = 'category';
          state.categoryFilter = category;
        } else {
          state.filter = 'all';
          state.categoryFilter = '';
          if (data.filter !== 'all') changed = true;
        }
      } else {
        state.filter = data.filter;
        state.categoryFilter = '';
      }
    } else if (data.filter !== undefined) {
      state.filter = 'all';
      state.categoryFilter = '';
      changed = true;
    }

    if (changed) savePrefs();
  }

  function loadTasks() {
    var result = readKey(KEYS.tasks);
    if (!result.ok || result.value === null) return;

    var data;
    try {
      data = JSON.parse(result.value);
      if (!Array.isArray(data)) throw new Error('Tasks are not an array');
    } catch (error) {
      addNotice(CORRUPT_TASKS);
      saveTasks();
      return;
    }

    var now = Date.now();
    var seen = new Set();
    var tasks = [];
    var skipped = 0;

    data.forEach(function (raw, index) {
      var task = sanitizeTask(raw, index, now);
      if (!task) {
        skipped += 1;
        return;
      }
      if (seen.has(task.id)) {
        do {
          task.id = makeId();
        } while (seen.has(task.id));
      }
      seen.add(task.id);
      tasks.push(task);
    });

    state.tasks = tasks;

    if (skipped > 0) {
      addNotice(skipped === data.length ? CORRUPT_TASKS : PARTIAL_TASKS);
      saveTasks();
    }
  }

  function sanitizeTask(raw, index, fallbackTime) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.title !== 'string') return null;

    var title = cleanTitle(raw.title);
    if (!title) return null;

    var id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(raw.id) ? raw.id : makeId();
    var createdAt = (typeof raw.createdAt === 'number' && isFinite(raw.createdAt) && raw.createdAt > 0)
      ? raw.createdAt
      : fallbackTime - index;

    return {
      id: id,
      title: title,
      dueDate: validDateString(raw.dueDate),
      priority: PRIORITIES.indexOf(raw.priority) !== -1 ? raw.priority : 'medium',
      category: cleanCategory(raw.category),
      completed: raw.completed === true,
      createdAt: createdAt
    };
  }

  /* ------------------------------------------------------------------------
     Task data helpers
     ------------------------------------------------------------------------ */

  function cleanTitle(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE).trim();
  }

  function cleanCategory(value) {
    var category = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    category = category.replace(/^#+\s*/, '').trim().slice(0, MAX_CATEGORY).trim();
    return category;
  }

  function getCategories() {
    var seen = new Map();
    state.tasks.forEach(function (task) {
      if (!task.category) return;
      var key = task.category.toLowerCase();
      if (!seen.has(key)) seen.set(key, task.category);
    });
    return Array.from(seen.values()).sort(function (a, b) {
      return a.localeCompare(b, undefined, { sensitivity: 'base' });
    });
  }

  function canonicalCategory(raw) {
    var cleaned = cleanCategory(raw);
    if (!cleaned) return '';
    var existing = getCategories().find(function (category) {
      return category.toLowerCase() === cleaned.toLowerCase();
    });
    return existing || cleaned;
  }

  function findTask(id) {
    for (var i = 0; i < state.tasks.length; i += 1) {
      if (state.tasks[i].id === id) return state.tasks[i];
    }
    return null;
  }

  /**
   * If the chosen category no longer exists after an edit/delete, fall back to
   * showing all tasks. Returns true when the preference changed.
   */
  function normalizeCategoryFilter() {
    if (state.filter !== 'category') {
      if (state.categoryFilter) {
        state.categoryFilter = '';
        return true;
      }
      return false;
    }

    var categories = getCategories();
    var wanted = state.categoryFilter.toLowerCase();
    var match = categories.find(function (category) {
      return category.toLowerCase() === wanted;
    });

    if (!match) {
      state.filter = 'all';
      state.categoryFilter = '';
      return true;
    }
    if (match !== state.categoryFilter) {
      state.categoryFilter = match;
      return true;
    }
    return false;
  }

  function matchesFilters(task) {
    if (state.filter === 'active' && task.completed) return false;
    if (state.filter === 'completed' && !task.completed) return false;
    if (state.filter === 'category' && task.category.toLowerCase() !== state.categoryFilter.toLowerCase()) {
      return false;
    }

    var query = state.search.trim().toLowerCase();
    if (!query) return true;

    return task.title.toLowerCase().indexOf(query) !== -1 ||
      task.category.toLowerCase().indexOf(query) !== -1;
  }

  function getVisibleTasks() {
    var indexed = [];
    state.tasks.forEach(function (task, index) {
      if (matchesFilters(task)) indexed.push({ task: task, index: index });
    });

    indexed.sort(function (a, b) {
      var first;
      var second;

      if (state.sort === 'added') {
        first = b.task.createdAt - a.task.createdAt;
        return first || (a.index - b.index);
      }

      if (state.sort === 'due') {
        first = a.task.dueDate;
        second = b.task.dueDate;
        if (first && second) {
          if (first < second) return -1;
          if (first > second) return 1;
          return a.index - b.index;
        }
        if (first) return -1;
        if (second) return 1;
        return a.index - b.index;
      }

      if (state.sort === 'priority') {
        first = PRIORITY_RANK[b.task.priority] - PRIORITY_RANK[a.task.priority];
        return first || (a.index - b.index);
      }

      return a.index - b.index;
    });

    return indexed.map(function (entry) {
      return entry.task;
    });
  }

  /**
   * Apply a new order for the currently visible tasks while leaving hidden
   * tasks anchored in their existing manual positions.
   */
  function applyVisibleOrder(orderedVisibleIds) {
    var visibleSet = new Set(orderedVisibleIds);
    var byId = new Map();
    state.tasks.forEach(function (task) {
      byId.set(task.id, task);
    });

    var queue = orderedVisibleIds.map(function (id) {
      return byId.get(id);
    }).filter(Boolean);

    if (queue.length !== orderedVisibleIds.length) return;

    var cursor = 0;
    state.tasks = state.tasks.map(function (task) {
      if (!visibleSet.has(task.id)) return task;
      var replacement = queue[cursor];
      cursor += 1;
      return replacement;
    });
  }

  /* ------------------------------------------------------------------------
     Announcements & focus helpers
     ------------------------------------------------------------------------ */

  function announce(message) {
    if (!els.announcer) return;
    window.clearTimeout(announceTimer);
    els.announcer.textContent = '';
    announceTimer = window.setTimeout(function () {
      els.announcer.textContent = message;
    }, 30);
  }

  function getTaskCard(id) {
    var cards = els.list.querySelectorAll('.task-item');
    for (var i = 0; i < cards.length; i += 1) {
      if (cards[i].dataset.taskId === id) return cards[i];
    }
    return null;
  }

  function focusTaskControl(id, selector) {
    var card = getTaskCard(id);
    if (!card) return false;
    var control = card.querySelector(selector);
    if (!control || control.disabled) return false;
    control.focus();
    return true;
  }

  /**
   * Remember which task control has focus so a drag-triggered render (which
   * rebuilds the list) can put focus back on the equivalent control.
   */
  function captureListFocus() {
    var active = document.activeElement;
    if (!(active instanceof Element) || !els.list.contains(active)) return null;
    var card = active.closest('.task-item');
    if (!card || !card.dataset.taskId) return null;
    for (var i = 0; i < LIST_FOCUS_SELECTORS.length; i += 1) {
      if (active.matches(LIST_FOCUS_SELECTORS[i])) {
        return { taskId: card.dataset.taskId, selector: LIST_FOCUS_SELECTORS[i] };
      }
    }
    return null;
  }

  function restoreListFocus(captured) {
    if (!captured) return;
    if (focusTaskControl(captured.taskId, captured.selector)) return;
    /* The control may now be disabled (e.g. "Move down" on the last task). */
    if (focusTaskControl(captured.taskId, '.edit-btn')) return;
    if (focusTaskControl(captured.taskId, '#edit-title')) return;
    focusTaskControl(captured.taskId, '.task-check');
  }

  function focusAfterListChange(preferredIndex) {
    var cards = Array.prototype.slice.call(els.list.querySelectorAll('.task-item'));
    if (cards.length > 0) {
      var safeIndex = Math.min(Math.max(preferredIndex, 0), cards.length - 1);
      var card = cards[safeIndex];
      var control = card.classList.contains('is-editing')
        ? card.querySelector('#edit-title')
        : (card.querySelector('.task-check') || card.querySelector('button'));
      if (control) {
        control.focus();
        return;
      }
    }

    if (!els.emptyNoResults.hidden) {
      els.emptyClearBtn.focus();
      return;
    }
    if (!els.emptyNoTasks.hidden) {
      els.emptyAddBtn.focus();
      return;
    }
    els.listHeading.focus();
  }

  function viewSummary(count) {
    if (count === 0) return 'No tasks shown.';
    return count + ' ' + plural(count, 'task', 'tasks') + ' shown.';
  }

  /* ------------------------------------------------------------------------
     Rendering
     ------------------------------------------------------------------------ */

  function cacheElements() {
    els.themeToggle = $('theme-toggle');
    els.themeColorMeta = $('theme-color-meta');
    els.storageNotice = $('storage-notice');
    els.noticeText = $('notice-text');
    els.noticeDismiss = $('notice-dismiss');
    els.todayLabel = $('today-label');
    els.remainingCount = $('remaining-count');
    els.completionText = $('completion-text');
    els.progressRing = $('progress-ring');
    els.ringValue = $('ring-value');
    els.progressPercent = $('progress-percent');

    els.addForm = $('add-form');
    els.newTitle = $('new-title');
    els.newTitleError = $('new-title-error');
    els.newDue = $('new-due');
    els.newPriority = $('new-priority');
    els.newCategory = $('new-category');
    els.categoryOptions = $('category-options');

    els.searchInput = $('search-input');
    els.searchKbd = $('search-kbd');
    els.clearSearch = $('clear-search');
    els.filterSelect = $('filter-select');
    els.sortSelect = $('sort-select');
    els.reorderHint = $('reorder-hint');

    els.listHeading = $('list-heading');
    els.listCount = $('list-count');
    els.list = $('task-list');
    els.emptyNoTasks = $('empty-no-tasks');
    els.emptyAddBtn = $('empty-add-btn');
    els.emptyNoResults = $('empty-no-results');
    els.emptyResultsTitle = $('empty-results-title');
    els.emptyResultsText = $('empty-results-text');
    els.emptyClearBtn = $('empty-clear-btn');

    els.announcer = $('announcer');
    els.toast = $('toast');
    els.toastMessage = $('toast-message');
    els.undoBtn = $('undo-btn');

    els.taskTemplate = $('task-template');
    els.editTemplate = $('edit-template');
  }

  function captureEditDraft() {
    var form = els.list.querySelector('.edit-form');
    if (!form) return;
    var card = form.closest('.task-item');
    if (!card || card.dataset.taskId !== state.editingId) return;

    var titleInput = form.querySelector('#edit-title');
    var dueInput = form.querySelector('#edit-due');
    var prioritySelect = form.querySelector('#edit-priority');
    var categoryInput = form.querySelector('#edit-category');
    if (!titleInput || !dueInput || !prioritySelect || !categoryInput) return;

    editDraft = {
      title: titleInput.value,
      dueDate: dueInput.value,
      priority: prioritySelect.value,
      category: categoryInput.value
    };
  }

  function render() {
    captureEditDraft();

    var categories = getCategories();
    var visible = getVisibleTasks();
    var editorVisible = state.editingId !== null && visible.some(function (task) {
      return task.id === state.editingId;
    });

    renderOverview();
    renderFilterOptions(categories);
    renderCategoryOptions(categories);
    syncControls();

    var manual = state.sort === 'manual';
    els.list.classList.toggle('is-manual', manual);
    els.list.classList.toggle('has-editor', editorVisible && state.editingId !== null);
    els.reorderHint.hidden = !(manual && visible.length > 0);
    if (manual && visible.length > 0) {
      els.list.setAttribute('aria-describedby', 'reorder-hint');
    } else {
      els.list.removeAttribute('aria-describedby');
    }

    els.list.textContent = '';
    var fragment = document.createDocumentFragment();
    visible.forEach(function (task, index) {
      if (task.id === state.editingId) {
        fragment.appendChild(buildEditItem(task));
      } else {
        fragment.appendChild(buildTaskItem(task, index, visible.length, manual));
      }
    });
    els.list.appendChild(fragment);

    var hasTasks = state.tasks.length > 0;
    var hasVisible = visible.length > 0;

    els.emptyNoTasks.hidden = hasTasks;
    els.emptyNoResults.hidden = !(hasTasks && !hasVisible);
    if (hasTasks && !hasVisible) renderNoResults();

    if (!hasTasks) {
      els.listCount.textContent = '';
    } else if (!hasVisible) {
      els.listCount.textContent = '0 of ' + state.tasks.length + ' shown';
    } else if (visible.length === state.tasks.length) {
      els.listCount.textContent = state.tasks.length + ' ' + plural(state.tasks.length, 'task', 'tasks');
    } else {
      els.listCount.textContent = visible.length + ' of ' + state.tasks.length + ' shown';
    }
  }

  function renderOverview() {
    var total = state.tasks.length;
    var done = 0;
    state.tasks.forEach(function (task) {
      if (task.completed) done += 1;
    });
    var remaining = total - done;
    var percent = total === 0 ? 0 : Math.round((done / total) * 100);
    var fraction = total === 0 ? 0 : done / total;

    els.remainingCount.textContent = remaining + ' ' + plural(remaining, 'task', 'tasks') + ' left';
    els.completionText.textContent = total === 0
      ? 'No tasks yet'
      : done + ' of ' + total + ' completed';
    els.progressPercent.textContent = percent + '%';
    els.progressRing.setAttribute('aria-valuenow', String(percent));
    els.progressRing.setAttribute('aria-valuetext', total === 0
      ? 'No tasks yet'
      : done + ' of ' + total + ' tasks completed, ' + remaining + ' left');
    els.ringValue.style.strokeDashoffset = String(ringCircumference * (1 - fraction));
    els.progressRing.classList.toggle('is-empty', done === 0);
  }

  function renderFilterOptions(categories) {
    var select = els.filterSelect;
    select.textContent = '';

    var options = [
      { value: 'all', label: 'All tasks' },
      { value: 'active', label: 'Active' },
      { value: 'completed', label: 'Completed' }
    ];

    categories.forEach(function (category) {
      options.push({ value: 'category:' + category, label: 'Category: ' + category });
    });

    options.forEach(function (item) {
      var option = document.createElement('option');
      option.value = item.value;
      option.textContent = item.label;
      select.appendChild(option);
    });

    var wanted = state.filter === 'category' ? 'category:' + state.categoryFilter : state.filter;
    var exists = false;
    for (var i = 0; i < select.options.length; i += 1) {
      if (select.options[i].value === wanted) {
        exists = true;
        break;
      }
    }
    select.value = exists ? wanted : 'all';
  }

  function renderCategoryOptions(categories) {
    els.categoryOptions.textContent = '';
    categories.forEach(function (category) {
      var option = document.createElement('option');
      option.value = category;
      els.categoryOptions.appendChild(option);
    });
  }

  function syncControls() {
    if (els.searchInput.value !== state.search) {
      els.searchInput.value = state.search;
    }
    els.searchKbd.hidden = state.search.length > 0;
    els.clearSearch.hidden = state.search.length === 0;
    els.sortSelect.value = state.sort;
  }

  function buildTaskItem(task, index, visibleCount, manual) {
    var item = els.taskTemplate.content.firstElementChild.cloneNode(true);
    item.dataset.taskId = task.id;
    if (task.completed) item.classList.add('is-completed');

    var handle = item.querySelector('.drag-handle');
    handle.hidden = !manual;

    var check = item.querySelector('.task-check');
    check.checked = task.completed;
    check.setAttribute('aria-label', task.completed
      ? 'Mark "' + task.title + '" as active'
      : 'Mark "' + task.title + '" as complete');

    item.querySelector('.task-title').textContent = task.title;

    var dueBadge = item.querySelector('.badge-due');
    var dueInfo = task.dueDate ? getDueInfo(task.dueDate, task.completed) : null;
    if (dueInfo) {
      dueBadge.hidden = false;
      dueBadge.querySelector('.due-text').textContent = dueInfo.label;
      dueBadge.querySelector('.due-prefix').textContent = dueInfo.status === 'overdue' ? '' : 'Due: ';
      dueBadge.title = 'Due ' + dueInfo.full;
      if (dueInfo.status === 'overdue') dueBadge.classList.add('is-overdue');
      if (dueInfo.status === 'soon') dueBadge.classList.add('is-soon');
    }

    var priorityBadge = item.querySelector('.badge-priority');
    priorityBadge.classList.add('priority-' + task.priority);
    priorityBadge.querySelector('.priority-text').textContent = PRIORITY_LABEL[task.priority];
    priorityBadge.title = 'Priority: ' + PRIORITY_LABEL[task.priority];

    var categoryBadge = item.querySelector('.badge-category');
    if (task.category) {
      categoryBadge.hidden = false;
      categoryBadge.querySelector('.category-text').textContent = '#' + task.category;
      categoryBadge.title = 'Category: ' + task.category;
    }

    var upButton = item.querySelector('.move-up');
    upButton.hidden = !manual;
    upButton.disabled = index === 0;
    upButton.setAttribute('aria-label', 'Move "' + task.title + '" up');
    upButton.title = 'Move up';

    var downButton = item.querySelector('.move-down');
    downButton.hidden = !manual;
    downButton.disabled = index === visibleCount - 1;
    downButton.setAttribute('aria-label', 'Move "' + task.title + '" down');
    downButton.title = 'Move down';

    var editButton = item.querySelector('.edit-btn');
    editButton.setAttribute('aria-label', 'Edit "' + task.title + '"');
    editButton.title = 'Edit task';

    var deleteButton = item.querySelector('.delete-btn');
    deleteButton.setAttribute('aria-label', 'Delete "' + task.title + '"');
    deleteButton.title = 'Delete task';

    return item;
  }

  function buildEditItem(task) {
    var item = els.editTemplate.content.firstElementChild.cloneNode(true);
    item.dataset.taskId = task.id;

    var form = item.querySelector('.edit-form');
    var titleInput = form.querySelector('#edit-title');
    var dueInput = form.querySelector('#edit-due');
    var prioritySelect = form.querySelector('#edit-priority');
    var categoryInput = form.querySelector('#edit-category');

    var draft = editDraft;
    titleInput.value = draft ? draft.title : task.title;
    dueInput.value = draft ? validDateString(draft.dueDate) : task.dueDate;
    prioritySelect.value = draft && PRIORITIES.indexOf(draft.priority) !== -1 ? draft.priority : task.priority;
    categoryInput.value = draft ? draft.category : task.category;

    return item;
  }

  function renderNoResults() {
    var query = state.search.trim();
    var title = 'No tasks found';
    var text = 'Try changing your search or filters.';
    var action = 'Clear search & filters';

    if (query) {
      title = 'No matches found';
      text = 'Nothing matches “' + truncate(query, 48) + '”. Try a different search or clear your filters.';
      action = 'Clear search & filters';
    } else if (state.filter === 'active') {
      title = 'All caught up';
      text = 'You have no active tasks left. Enjoy the quiet, or show everything again.';
      action = 'Show all tasks';
    } else if (state.filter === 'completed') {
      title = 'No completed tasks yet';
      text = 'Check something off and it will land here.';
      action = 'Show all tasks';
    } else if (state.filter === 'category') {
      title = 'Nothing in this category';
      text = 'There are no tasks in “' + truncate(state.categoryFilter, 30) + '” right now.';
      action = 'Show all tasks';
    }

    els.emptyResultsTitle.textContent = title;
    els.emptyResultsText.textContent = text;
    els.emptyClearBtn.textContent = action;
  }

  /* ------------------------------------------------------------------------
     Theme
     ------------------------------------------------------------------------ */

  function applyTheme(theme, persist, announceChange) {
    state.theme = theme;
    var root = document.documentElement;
    root.setAttribute('data-theme', theme);
    root.style.colorScheme = theme;
    if (els.themeColorMeta) {
      /* Read --bg from the stylesheet tokens so the browser chrome colour can
         never drift from the palette in styles.css. */
      var themeBg = '';
      try {
        themeBg = window.getComputedStyle(root).getPropertyValue('--bg').trim();
      } catch (error) { /* keep the existing meta colour */ }
      if (themeBg) els.themeColorMeta.setAttribute('content', themeBg);
    }

    var nextLabel = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
    if (els.themeToggle) {
      els.themeToggle.setAttribute('aria-label', nextLabel);
      els.themeToggle.setAttribute('title', nextLabel);
    }

    if (persist) writeKey(KEYS.theme, theme);
    if (announceChange) announce(theme === 'dark' ? 'Dark theme enabled.' : 'Light theme enabled.');
  }

  function handleThemeToggle() {
    var next = state.theme === 'dark' ? 'light' : 'dark';
    explicitThemeSaved = true;
    applyTheme(next, true, true);
  }

  function watchSystemTheme() {
    if (explicitThemeSaved || typeof window.matchMedia !== 'function') return;
    try {
      systemThemeMedia = window.matchMedia('(prefers-color-scheme: dark)');
      var handler = function (event) {
        if (explicitThemeSaved) return;
        applyTheme(event.matches ? 'dark' : 'light', false, false);
      };
      if (typeof systemThemeMedia.addEventListener === 'function') {
        systemThemeMedia.addEventListener('change', handler);
      } else if (typeof systemThemeMedia.addListener === 'function') {
        systemThemeMedia.addListener(handler);
      }
    } catch (error) { /* Following the system theme is optional. */ }
  }

  /* ------------------------------------------------------------------------
     Add task
     ------------------------------------------------------------------------ */

  function setFieldError(input, errorEl, message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
    input.setAttribute('aria-invalid', 'true');
  }

  function clearFieldError(input, errorEl) {
    errorEl.textContent = '';
    errorEl.hidden = true;
    input.removeAttribute('aria-invalid');
  }

  function handleAddSubmit(event) {
    event.preventDefault();

    var title = cleanTitle(els.newTitle.value);
    if (!title) {
      setFieldError(els.newTitle, els.newTitleError, 'Give your task a title first.');
      els.newTitle.focus();
      announce('Task not added. Give your task a title first.');
      return;
    }

    var now = Date.now();
    var id = makeId();
    while (findTask(id)) id = makeId();

    var task = {
      id: id,
      title: title,
      dueDate: validDateString(els.newDue.value),
      priority: PRIORITIES.indexOf(els.newPriority.value) !== -1 ? els.newPriority.value : 'medium',
      category: canonicalCategory(els.newCategory.value),
      completed: false,
      createdAt: now
    };

    state.tasks.unshift(task);

    var visible = getVisibleTasks();
    var resetView = !visible.some(function (item) {
      return item.id === task.id;
    });

    if (resetView) {
      state.filter = 'all';
      state.categoryFilter = '';
      state.search = '';
      savePrefs();
    }

    saveTasks();
    els.addForm.reset();
    els.newPriority.value = 'medium';
    clearFieldError(els.newTitle, els.newTitleError);
    render();
    els.newTitle.focus();

    if (resetView) {
      announce('Task added. Search and filters were cleared so it is visible.');
    } else {
      announce('Task added: ' + truncate(title, 90));
    }
  }

  /* ------------------------------------------------------------------------
     Complete, delete, undo
     ------------------------------------------------------------------------ */

  function getVisibleIndex(id) {
    var visible = getVisibleTasks();
    for (var i = 0; i < visible.length; i += 1) {
      if (visible[i].id === id) return i;
    }
    return -1;
  }

  function toggleTask(id, completed, checkbox) {
    var task = findTask(id);
    if (!task) return;

    /* Some browsers (Safari) do not focus a checkbox on mouse click, leaving
       focus on <body>; treat that as focused so the rebuild keeps it there. */
    var active = document.activeElement;
    var wasFocused = active === checkbox || !active || active === document.body || active === document.documentElement;
    var previousIndex = getVisibleIndex(id);

    task.completed = completed;
    saveTasks();
    render();

    if (wasFocused) {
      if (focusTaskControl(id, '.task-check')) {
        // Focus stays on the same task when it is still visible.
      } else {
        focusAfterListChange(previousIndex);
      }
    }

    announce(completed
      ? 'Completed: ' + truncate(task.title, 90)
      : 'Marked active: ' + truncate(task.title, 90));
  }

  function deleteTask(id) {
    var taskIndex = state.tasks.findIndex(function (item) {
      return item.id === id;
    });
    if (taskIndex === -1) return;

    var visibleIndex = getVisibleIndex(id);
    var snapshot = Object.assign({}, state.tasks[taskIndex]);

    state.tasks.splice(taskIndex, 1);
    if (state.editingId === id) {
      state.editingId = null;
      editDraft = null;
    }

    var prefsChanged = normalizeCategoryFilter();
    if (prefsChanged) savePrefs();
    saveTasks();
    render();

    showUndo(snapshot, taskIndex, visibleIndex);
    announce('Deleted “' + truncate(snapshot.title, 90) + '”. Undo is available.');
  }

  function showUndo(taskSnapshot, taskIndex, visibleIndex) {
    window.clearTimeout(undoTimer);
    pendingUndo = {
      task: taskSnapshot,
      index: taskIndex,
      visibleIndex: visibleIndex
    };

    els.toastMessage.textContent = 'Deleted “' + truncate(taskSnapshot.title, 70) + '”';
    els.undoBtn.setAttribute('aria-label', 'Undo deleting “' + truncate(taskSnapshot.title, 90) + '”');
    els.undoBtn.setAttribute('aria-describedby', 'toast-message');

    if (els.toast.hidden) {
      els.toast.hidden = false;
    }

    els.undoBtn.focus({ preventScroll: true });
    undoTimer = window.setTimeout(expireUndo, UNDO_MS);
  }

  function hideToast() {
    els.toast.hidden = true;
    els.undoBtn.removeAttribute('aria-describedby');
  }

  function expireUndo() {
    if (!pendingUndo) return;
    var hadFocus = els.toast.contains(document.activeElement);
    var fallbackIndex = pendingUndo.visibleIndex;
    pendingUndo = null;
    hideToast();

    if (hadFocus) {
      focusAfterListChange(fallbackIndex);
    }
  }

  function undoDelete() {
    if (!pendingUndo) return;

    window.clearTimeout(undoTimer);
    var undo = pendingUndo;
    pendingUndo = null;
    hideToast();

    if (findTask(undo.task.id)) {
      undo.task.id = makeId();
    }

    var insertAt = Math.min(Math.max(undo.index, 0), state.tasks.length);
    state.tasks.splice(insertAt, 0, undo.task);

    if (normalizeCategoryFilter()) savePrefs();
    saveTasks();
    render();

    var visible = getVisibleTasks().some(function (task) {
      return task.id === undo.task.id;
    });

    if (visible) {
      focusTaskControl(undo.task.id, '.edit-btn');
      announce('Restored “' + truncate(undo.task.title, 90) + '”.');
    } else {
      focusAfterListChange(undo.visibleIndex);
      announce('Restored “' + truncate(undo.task.title, 90) + '”. It is hidden by the current filters.');
    }
  }

  /* ------------------------------------------------------------------------
     Edit task
     ------------------------------------------------------------------------ */

  function focusEditTitle(id) {
    var card = getTaskCard(id);
    if (!card) return;
    var input = card.querySelector('#edit-title');
    if (!input) return;

    input.focus({ preventScroll: true });
    try {
      input.setSelectionRange(input.value.length, input.value.length);
    } catch (error) { /* date and other inputs do not support selection ranges */ }
    card.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }

  function startEdit(id) {
    var task = findTask(id);
    if (!task) return;

    if (state.editingId === id) {
      focusEditTitle(id);
      return;
    }

    state.editingId = id;
    editDraft = null;
    render();
    focusEditTitle(id);
  }

  function cancelEdit(id) {
    if (state.editingId !== id) return;
    state.editingId = null;
    editDraft = null;
    render();
    focusTaskControl(id, '.edit-btn');
  }

  function saveEdit(id) {
    var card = getTaskCard(id);
    var task = findTask(id);
    if (!card || !task) return;

    var form = card.querySelector('.edit-form');
    if (!form) return;

    var titleInput = form.querySelector('#edit-title');
    var errorEl = form.querySelector('#edit-title-error');
    var dueInput = form.querySelector('#edit-due');
    var prioritySelect = form.querySelector('#edit-priority');
    var categoryInput = form.querySelector('#edit-category');

    var title = cleanTitle(titleInput.value);
    if (!title) {
      setFieldError(titleInput, errorEl, 'Give your task a title first.');
      titleInput.focus();
      announce('Changes not saved. Give your task a title first.');
      return;
    }

    var previousIndex = getVisibleIndex(id);

    task.title = title;
    task.dueDate = validDateString(dueInput.value);
    task.priority = PRIORITIES.indexOf(prioritySelect.value) !== -1 ? prioritySelect.value : 'medium';
    task.category = canonicalCategory(categoryInput.value);

    state.editingId = null;
    editDraft = null;

    if (normalizeCategoryFilter()) savePrefs();
    saveTasks();
    render();

    var isVisible = getVisibleTasks().some(function (item) {
      return item.id === id;
    });

    if (isVisible) {
      focusTaskControl(id, '.edit-btn');
    } else {
      focusAfterListChange(previousIndex);
    }

    announce(isVisible
      ? 'Task updated.'
      : 'Task updated and is no longer shown by the current filters.');
  }

  /* ------------------------------------------------------------------------
     Search, filter, sort
     ------------------------------------------------------------------------ */

  function handleSearchInput() {
    state.search = els.searchInput.value;
    render();

    window.clearTimeout(searchAnnounceTimer);
    searchAnnounceTimer = window.setTimeout(function () {
      var query = state.search.trim();
      var count = getVisibleTasks().length;
      if (query && count === 0) {
        announce('No tasks match your search.');
      } else if (query) {
        announce(viewSummary(count));
      } else {
        announce('Search cleared. ' + viewSummary(count));
      }
    }, 450);
  }

  function clearSearch(announceChange) {
    window.clearTimeout(searchAnnounceTimer);
    state.search = '';
    render();
    els.searchInput.focus();
    if (announceChange) announce('Search cleared.');
  }

  function handleClearSearch() {
    if (state.search.length === 0) return;
    clearSearch(true);
  }

  function handleSearchKeydown(event) {
    if (event.key !== 'Escape') return;
    if (els.searchInput.value.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    clearSearch(true);
  }

  function handleFilterChange() {
    var value = els.filterSelect.value;
    if (value.indexOf('category:') === 0) {
      state.filter = 'category';
      state.categoryFilter = value.slice('category:'.length);
    } else if (FILTERS.indexOf(value) !== -1 && value !== 'category') {
      state.filter = value;
      state.categoryFilter = '';
    } else {
      state.filter = 'all';
      state.categoryFilter = '';
    }

    savePrefs();
    render();

    var count = getVisibleTasks().length;
    var label;
    if (state.filter === 'category') {
      label = 'Filtered by category ' + state.categoryFilter;
    } else if (state.filter === 'active') {
      label = 'Showing active tasks';
    } else if (state.filter === 'completed') {
      label = 'Showing completed tasks';
    } else {
      label = 'Showing all tasks';
    }
    announce(label + '. ' + viewSummary(count));
  }

  function handleSortChange() {
    var value = els.sortSelect.value;
    state.sort = SORTS.indexOf(value) !== -1 ? value : 'manual';
    savePrefs();
    render();

    var count = getVisibleTasks().length;
    var message = 'Sorted by ' + SORT_LABEL[state.sort].toLowerCase() + '. ' + viewSummary(count);
    if (state.sort === 'manual' && count > 0) {
      message += ' Drag handles and move buttons are available.';
    }
    announce(message);
  }

  function clearFiltersAndSearch() {
    window.clearTimeout(searchAnnounceTimer);
    state.filter = 'all';
    state.categoryFilter = '';
    state.search = '';
    savePrefs();
    render();
    els.searchInput.focus();
    announce('Search and filters cleared.');
  }

  function focusComposer() {
    els.newTitle.focus({ preventScroll: true });
    els.newTitle.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }

  /* ------------------------------------------------------------------------
     Reordering — keyboard buttons
     ------------------------------------------------------------------------ */

  function focusMoveButton(id, delta) {
    var card = getTaskCard(id);
    if (!card) return;
    var preferred = card.querySelector(delta < 0 ? '.move-up' : '.move-down');
    var other = card.querySelector(delta < 0 ? '.move-down' : '.move-up');

    if (preferred && !preferred.disabled) {
      preferred.focus();
    } else if (other && !other.disabled) {
      other.focus();
    } else {
      var editButton = card.querySelector('.edit-btn');
      if (editButton) editButton.focus();
    }
  }

  function moveTask(id, delta) {
    if (state.sort !== 'manual') return;

    var visible = getVisibleTasks();
    var from = visible.findIndex(function (task) {
      return task.id === id;
    });
    var to = from + delta;
    if (from === -1 || to < 0 || to >= visible.length) return;

    var orderedIds = visible.map(function (task) {
      return task.id;
    });
    var swapped = orderedIds[to];
    orderedIds[to] = orderedIds[from];
    orderedIds[from] = swapped;

    applyVisibleOrder(orderedIds);
    saveTasks();
    render();
    focusMoveButton(id, delta);
    announce('Moved “' + truncate(visible[from].title, 80) + '” to position ' + (to + 1) + ' of ' + visible.length + '.');
  }

  /* ------------------------------------------------------------------------
     Reordering — pointer drag and drop
     ------------------------------------------------------------------------ */

  function getVisibleIdsFromDom() {
    var ids = [];
    var cards = els.list.querySelectorAll('.task-item');
    for (var i = 0; i < cards.length; i += 1) {
      if (cards[i].dataset.taskId) ids.push(cards[i].dataset.taskId);
    }
    return ids;
  }

  function onListPointerDown(event) {
    if (state.sort !== 'manual' || drag) return;
    if (!(event.target instanceof Element)) return;

    var handle = event.target.closest('.drag-handle');
    if (!handle || !els.list.contains(handle)) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    var item = handle.closest('.task-item');
    if (!item || !item.dataset.taskId || item.classList.contains('is-editing')) return;

    var rect = item.getBoundingClientRect();
    event.preventDefault();

    drag = {
      pointerId: event.pointerId,
      handle: handle,
      item: item,
      taskId: item.dataset.taskId,
      startX: event.clientX,
      startY: event.clientY,
      offsetY: event.clientY - rect.top,
      lastY: event.clientY,
      ghost: null,
      started: false,
      originalIds: getVisibleIdsFromDom(),
      /* Moving a card in the DOM can drop focus, so remember it up front. */
      focus: captureListFocus(),
      raf: 0
    };

    try {
      handle.setPointerCapture(event.pointerId);
    } catch (error) { /* Pointer capture is a progressive enhancement. */ }

    window.addEventListener('pointermove', onDragMove, { passive: false });
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', onDragCancel);
    window.addEventListener('blur', onDragCancel);
    document.addEventListener('keydown', onDragKeyDown, true);
  }

  function startDrag() {
    var rect = drag.item.getBoundingClientRect();
    var ghost = drag.item.cloneNode(true);

    ghost.classList.remove('is-dragging');
    ghost.classList.add('drag-ghost');
    ghost.removeAttribute('data-task-id');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.setAttribute('inert', '');
    Array.prototype.forEach.call(ghost.querySelectorAll('[id]'), function (node) {
      node.removeAttribute('id');
    });

    ghost.style.width = rect.width + 'px';
    ghost.style.left = rect.left + 'px';
    ghost.style.top = (drag.lastY - drag.offsetY) + 'px';
    document.body.appendChild(ghost);

    drag.ghost = ghost;
    drag.started = true;
    drag.item.classList.add('is-dragging');
    document.body.classList.add('is-dragging-task');
    drag.raf = window.requestAnimationFrame(autoScrollStep);
  }

  function onDragMove(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    drag.lastY = event.clientY;

    if (!drag.started) {
      var dx = event.clientX - drag.startX;
      var dy = event.clientY - drag.startY;
      if (Math.sqrt(dx * dx + dy * dy) < DRAG_THRESHOLD) return;
      startDrag();
    }

    drag.ghost.style.top = (event.clientY - drag.offsetY) + 'px';
    reorderForPointer(event.clientY);
  }

  function reorderForPointer(clientY) {
    if (!drag || !drag.started) return;

    var dragging = drag.item;
    var others = Array.prototype.filter.call(els.list.children, function (node) {
      return node !== dragging && node.classList.contains('task-item');
    });
    if (others.length === 0) return;

    var target = null;
    var placeBefore = false;
    var i;
    var rect;

    for (i = 0; i < others.length; i += 1) {
      rect = others[i].getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) {
        target = others[i];
        placeBefore = clientY < rect.top + rect.height / 2;
        break;
      }
    }

    if (!target) {
      for (i = 0; i < others.length; i += 1) {
        rect = others[i].getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
          target = others[i];
          placeBefore = true;
          break;
        }
      }
    }

    if (target) {
      var reference = placeBefore ? target : target.nextSibling;
      if (dragging.nextSibling !== reference) {
        els.list.insertBefore(dragging, reference);
      }
    } else {
      var last = others[others.length - 1];
      if (last.nextSibling !== dragging) {
        els.list.insertBefore(dragging, last.nextSibling);
      }
    }
  }

  function autoScrollStep() {
    if (!drag || !drag.started) return;

    var edge = 72;
    var maxSpeed = 16;
    var delta = 0;
    var bottomDistance = window.innerHeight - drag.lastY;

    if (drag.lastY < edge) {
      delta = -Math.min(maxSpeed, Math.ceil(((edge - drag.lastY) / edge) * maxSpeed));
    } else if (bottomDistance < edge) {
      delta = Math.min(maxSpeed, Math.ceil(((edge - bottomDistance) / edge) * maxSpeed));
    }

    if (delta !== 0) {
      var before = window.scrollY;
      window.scrollBy(0, delta);
      if (window.scrollY !== before) reorderForPointer(drag.lastY);
    }

    drag.raf = window.requestAnimationFrame(autoScrollStep);
  }

  function onDragEnd(event) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    finishDrag(true);
  }

  function onDragCancel() {
    if (!drag) return;
    finishDrag(false);
  }

  function onDragKeyDown(event) {
    if (!drag || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finishDrag(false);
  }

  function finishDrag(commit) {
    if (!drag) return;

    var current = drag;
    drag = null;

    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onDragCancel);
    window.removeEventListener('blur', onDragCancel);
    document.removeEventListener('keydown', onDragKeyDown, true);

    if (current.raf) window.cancelAnimationFrame(current.raf);
    try {
      if (current.handle.hasPointerCapture && current.handle.hasPointerCapture(current.pointerId)) {
        current.handle.releasePointerCapture(current.pointerId);
      }
    } catch (error) { /* The pointer may already be released. */ }

    if (current.ghost) current.ghost.remove();
    current.item.classList.remove('is-dragging');
    document.body.classList.remove('is-dragging-task');

    if (!current.started) return;

    if (!commit) {
      var cancelledIds = getVisibleIdsFromDom();
      if (cancelledIds.join('|') !== current.originalIds.join('|')) render();
      restoreListFocus(current.focus);
      return;
    }

    var newIds = getVisibleIdsFromDom();
    if (newIds.join('|') === current.originalIds.join('|')) {
      restoreListFocus(current.focus);
      return;
    }

    var task = findTask(current.taskId);
    applyVisibleOrder(newIds);
    saveTasks();
    render();
    restoreListFocus(current.focus);

    if (task) {
      announce('Moved “' + truncate(task.title, 80) + '” to position ' + (newIds.indexOf(current.taskId) + 1) + ' of ' + newIds.length + '.');
    }
  }

  /* ------------------------------------------------------------------------
     List event delegation
     ------------------------------------------------------------------------ */

  function handleListClick(event) {
    if (!(event.target instanceof Element)) return;

    var button = event.target.closest('button');
    if (!button || !els.list.contains(button)) return;

    var card = button.closest('.task-item');
    if (!card || !card.dataset.taskId) return;
    var id = card.dataset.taskId;

    if (button.classList.contains('move-up')) {
      moveTask(id, -1);
    } else if (button.classList.contains('move-down')) {
      moveTask(id, 1);
    } else if (button.classList.contains('edit-btn')) {
      startEdit(id);
    } else if (button.classList.contains('delete-btn')) {
      deleteTask(id);
    } else if (button.classList.contains('edit-cancel')) {
      cancelEdit(id);
    }
  }

  function handleListChange(event) {
    if (!(event.target instanceof Element)) return;
    if (!event.target.classList.contains('task-check')) return;

    var card = event.target.closest('.task-item');
    if (!card || !card.dataset.taskId) return;
    toggleTask(card.dataset.taskId, event.target.checked, event.target);
  }

  function handleListSubmit(event) {
    if (!(event.target instanceof Element) || !event.target.classList.contains('edit-form')) return;
    event.preventDefault();

    var card = event.target.closest('.task-item');
    if (!card || !card.dataset.taskId) return;
    saveEdit(card.dataset.taskId);
  }

  function handleListInput(event) {
    if (!(event.target instanceof Element) || event.target.id !== 'edit-title') return;
    var form = event.target.closest('.edit-form');
    if (!form) return;
    var errorEl = form.querySelector('#edit-title-error');
    if (errorEl) clearFieldError(event.target, errorEl);
  }

  function handleListKeydown(event) {
    if (event.key !== 'Escape') return;
    if (!(event.target instanceof Element)) return;

    var form = event.target.closest('.edit-form');
    if (!form) return;

    var card = form.closest('.task-item');
    if (!card || !card.dataset.taskId) return;

    event.preventDefault();
    event.stopPropagation();
    cancelEdit(card.dataset.taskId);
  }

  /* ------------------------------------------------------------------------
     Global keyboard shortcut
     ------------------------------------------------------------------------ */

  function handleGlobalKeydown(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key !== '/' || drag) return;
    if (isEditableTarget(event.target)) return;
    if (document.querySelector('.edit-form') && event.target instanceof Element && event.target.closest('.edit-form')) return;

    event.preventDefault();
    els.searchInput.focus();
    els.searchInput.select();
  }

  /* ------------------------------------------------------------------------
     Wiring & start-up
     ------------------------------------------------------------------------ */

  function bindEvents() {
    els.addForm.addEventListener('submit', handleAddSubmit);
    els.newTitle.addEventListener('input', function () {
      if (els.newTitle.getAttribute('aria-invalid') === 'true') {
        clearFieldError(els.newTitle, els.newTitleError);
      }
    });

    els.themeToggle.addEventListener('click', handleThemeToggle);
    els.noticeDismiss.addEventListener('click', dismissNotice);

    els.searchInput.addEventListener('input', handleSearchInput);
    els.searchInput.addEventListener('keydown', handleSearchKeydown);
    els.clearSearch.addEventListener('click', handleClearSearch);
    els.filterSelect.addEventListener('change', handleFilterChange);
    els.sortSelect.addEventListener('change', handleSortChange);

    els.emptyAddBtn.addEventListener('click', focusComposer);
    els.emptyClearBtn.addEventListener('click', clearFiltersAndSearch);
    els.undoBtn.addEventListener('click', undoDelete);

    els.list.addEventListener('click', handleListClick);
    els.list.addEventListener('change', handleListChange);
    els.list.addEventListener('submit', handleListSubmit);
    els.list.addEventListener('input', handleListInput);
    els.list.addEventListener('keydown', handleListKeydown);
    els.list.addEventListener('pointerdown', onListPointerDown);

    document.addEventListener('keydown', handleGlobalKeydown);
  }

  function init() {
    cacheElements();
    els.todayLabel.textContent = formatTodayLabel();

    var radius = els.ringValue.r.baseVal.value;
    ringCircumference = 2 * Math.PI * radius;
    els.ringValue.style.strokeDasharray = String(ringCircumference);
    els.ringValue.style.strokeDashoffset = String(ringCircumference);

    loadPreferences();
    loadTasks();

    var savedTheme = readStoredThemeValue();
    var documentTheme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    explicitThemeSaved = savedTheme !== null;
    applyTheme(savedTheme || documentTheme, false, false);
    watchSystemTheme();

    if (normalizeCategoryFilter()) savePrefs();

    bindEvents();
    render();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

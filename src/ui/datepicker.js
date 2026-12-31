/*
 * Persian (Jalali) date picker.
 *
 * A text field that accepts typed Jalali dates plus a calendar popover with
 * Persian month/weekday names, optional hour/minute selects, a today marker
 * and a selected-day marker. The control never stores a display string:
 * `getValue()` returns an ISO-8601 instant (with time) or a local date-only
 * key `YYYY-MM-DD`, exactly the values the rest of the app already stores.
 */
(function (root) {
  'use strict';
  const CM = root.CM;
  const D = CM.dom;
  const U = CM.util;
  const J = CM.jalali;
  const h = D.h;

  let openInstance = null;

  function create(options) {
    const opts = options || {};
    const withTime = !!opts.withTime;
    const dateOnly = opts.dateOnly == null ? !withTime : !!opts.dateOnly;

    let selected = null;
    let view = null;
    let hour = 0;
    let minute = 0;

    const instance = {
      el: null,
      input: null,
      onChange: typeof opts.onChange === 'function' ? opts.onChange : null,
      getValue: getValue,
      setValue: setValue,
      hasText: () => input.value.trim() !== '',
      isValid: () => input.getAttribute('aria-invalid') !== 'true',
      focus: () => input.focus(),
      close: closePop
    };

    const input = h('input', {
      class: 'input dp-input',
      type: 'text',
      dir: 'ltr',
      autocomplete: 'off',
      spellcheck: 'false',
      inputmode: 'numeric',
      'aria-label': opts.ariaLabel || (withTime ? 'تاریخ و زمان' : 'تاریخ'),
      // The placeholder is a prompt, never a date: a real-looking example is
      // read as a value already recorded. The typing format moves to the title.
      placeholder: opts.placeholder || (withTime ? 'انتخاب تاریخ و ساعت' : 'انتخاب تاریخ'),
      title: opts.title || (withTime ? 'قالب: ۱۴۰۴/۰۹/۱۲ ۱۴:۳۰' : 'قالب: ۱۴۰۴/۰۹/۱۲')
    });
    if (opts.id) input.id = opts.id;

    const toggleBtn = h('button', {
      class: 'dp-toggle',
      type: 'button',
      'aria-label': 'باز کردن تقویم',
      title: 'تقویم',
      onclick: () => toggle()
    }, D.icon('calendar', 17));

    const el = h('div', { class: 'dp' }, h('div', { class: 'dp-field' }, input, toggleBtn));
    instance.el = el;
    instance.input = input;

    const hourSelect = withTime ? buildTimeSelect('ساعت', 0, 23, 1) : null;
    // Every minute is selectable: an assignment may start at ۱۴:۰۷, and the
    // server validates the same 0..59 range. A coarser step silently changed the
    // moment the teacher picked.
    const minuteSelect = withTime ? buildTimeSelect('دقیقه', 0, 59, 1) : null;
    const timeRow = withTime
      ? h('div', { class: 'dp-time' }, h('span', { text: 'ساعت' }), hourSelect, h('span', { text: ':' }), minuteSelect)
      : null;

    const titleEl = h('div', { class: 'dp-title' });
    const gridEl = h('div', { class: 'dp-grid' });
    const weekEl = h('div', { class: 'dp-weekdays', 'aria-hidden': 'true' },
      J.WEEKDAYS.map((word) => h('span', { text: word })));
    const navPrev = h('button', {
      class: 'dp-nav-btn', type: 'button', 'aria-label': 'ماه قبل', title: 'ماه قبل',
      onclick: () => shiftMonth(-1)
    }, D.icon('arrowRight', 16));
    const navNext = h('button', {
      class: 'dp-nav-btn', type: 'button', 'aria-label': 'ماه بعد', title: 'ماه بعد',
      onclick: () => shiftMonth(1)
    }, D.icon('arrowLeft', 16));
    const pop = h('div', { class: 'dp-pop', role: 'dialog', 'aria-label': 'انتخاب تاریخ' },
      h('div', { class: 'dp-nav' }, navPrev, titleEl, navNext),
      weekEl,
      gridEl,
      timeRow,
      h('div', { class: 'dp-foot' },
        h('button', { type: 'button', onclick: () => pickToday() }, 'امروز'),
        h('button', { type: 'button', onclick: () => clear() }, 'پاک کردن')
      )
    );

    const start = new Date();
    hour = start.getHours();
    minute = start.getMinutes();
    view = J.partsOf(start);

    setValue(opts.value);

    input.addEventListener('change', onTypedChange);
    input.addEventListener('focus', openPop);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        input.blur();
      }
    });
    if (hourSelect) hourSelect.addEventListener('change', onTimeChange);
    if (minuteSelect) minuteSelect.addEventListener('change', onTimeChange);

    return instance;

    // ------------------------------------------------------------- helpers
    function buildTimeSelect(label, from, to, step) {
      const options = [];
      for (let value = from; value <= to; value += step) {
        options.push({ value: String(value), label: U.toPersianDigits(String(value).padStart(2, '0')) });
      }
      return D.select(options, String(from), { 'aria-label': label });
    }

    function ensureMinuteOption(value) {
      if (!minuteSelect) return;
      const exists = Array.from(minuteSelect.options).some((option) => Number(option.value) === value);
      if (!exists) {
        minuteSelect.appendChild(h('option', { value: String(value), text: U.toPersianDigits(String(value).padStart(2, '0')) }));
        Array.from(minuteSelect.options)
          .sort((a, b) => Number(a.value) - Number(b.value))
          .forEach((option) => minuteSelect.appendChild(option));
      }
      minuteSelect.value = String(value);
    }

    function syncTimeSelects() {
      if (hourSelect) hourSelect.value = String(hour);
      ensureMinuteOption(minute);
    }

    function syncInput() {
      input.value = selected ? J.formatInput(J.partsOf(selected), withTime, selected.getHours(), selected.getMinutes()) : '';
      input.setAttribute('aria-invalid', 'false');
    }

    function getValue() {
      if (!selected) return null;
      return dateOnly ? J.toDateOnly(selected) : selected.toISOString();
    }

    function notify() {
      syncInput();
      if (typeof instance.onChange === 'function') instance.onChange(getValue());
    }

    function setValue(value) {
      selected = null;
      if (value) {
        const date = U.isDateOnly(value) ? J.fromDateOnly(value) : new Date(value);
        if (date && !Number.isNaN(date.getTime())) selected = date;
      }
      if (selected) {
        hour = selected.getHours();
        minute = selected.getMinutes();
        view = J.partsOf(selected);
        syncTimeSelects();
      }
      syncInput();
      if (openInstance === instance) renderGrid();
    }

    function renderGrid() {
      if (!view) return;
      const today = J.partsOf(new Date());
      const chosen = selected ? J.partsOf(selected) : null;
      const offset = J.weekdayIndex(J.toDate(view.jy, view.jm, 1));
      const length = J.jalaaliMonthLength(view.jy, view.jm);

      titleEl.textContent = J.MONTHS[view.jm - 1] + ' ' + U.toPersianDigits(String(view.jy));
      gridEl.textContent = '';

      for (let i = 0; i < offset; i += 1) {
        gridEl.appendChild(h('span', { class: 'dp-day is-empty' }));
      }

      for (let day = 1; day <= length; day += 1) {
        const isToday = today && today.jy === view.jy && today.jm === view.jm && today.jd === day;
        const isSelected = chosen && chosen.jy === view.jy && chosen.jm === view.jm && chosen.jd === day;
        const cell = h('button', {
          type: 'button',
          class: 'dp-day' + (isToday ? ' is-today' : '') + (isSelected ? ' is-selected' : ''),
          'aria-label': U.toPersianDigits(String(day)) + ' ' + J.MONTHS[view.jm - 1],
          onclick: () => pickDay(day)
        }, U.toPersianDigits(String(day)));
        if (isToday) cell.setAttribute('aria-current', 'date');
        if (isSelected) cell.setAttribute('aria-pressed', 'true');
        gridEl.appendChild(cell);
      }
    }

    function shiftMonth(delta) {
      view = J.addMonths(view.jy, view.jm, delta);
      renderGrid();
      place();
    }

    function pickDay(day) {
      selected = J.toDate(view.jy, view.jm, day, withTime ? hour : 0, withTime ? minute : 0);
      notify();
      renderGrid();
      if (!withTime) closePop();
    }

    function pickToday() {
      const now = new Date();
      selected = now;
      hour = now.getHours();
      minute = now.getMinutes();
      view = J.partsOf(now);
      syncTimeSelects();
      notify();
      renderGrid();
      if (!withTime) closePop();
    }

    function clear() {
      selected = null;
      notify();
      renderGrid();
      if (!withTime) closePop();
    }

    function onTypedChange() {
      const text = input.value.trim();
      if (!text) {
        selected = null;
        notify();
        return;
      }
      const parsed = J.parseInput(text);
      if (!parsed) {
        input.setAttribute('aria-invalid', 'true');
        return;
      }
      if (parsed.hour != null) hour = parsed.hour;
      if (parsed.minute != null) minute = parsed.minute;
      selected = J.toDate(parsed.jy, parsed.jm, parsed.jd, withTime ? hour : 0, withTime ? minute : 0);
      view = { jy: parsed.jy, jm: parsed.jm };
      syncTimeSelects();
      notify();
      if (openInstance === instance) renderGrid();
    }

    function onTimeChange() {
      hour = Number(hourSelect.value);
      minute = Number(minuteSelect.value);
      if (!selected) return;
      const parts = J.partsOf(selected);
      selected = J.toDate(parts.jy, parts.jm, parts.jd, hour, minute);
      notify();
      renderGrid();
    }

    function openPop() {
      if (openInstance === instance) return;
      if (openInstance) openInstance.close();
      openInstance = instance;
      syncTimeSelects();
      document.body.appendChild(pop);
      renderGrid();
      place();
      document.addEventListener('mousedown', onDocMouseDown, true);
      document.addEventListener('keydown', onKeyDown);
      document.addEventListener('cm:modal-closed', closePop);
      window.addEventListener('resize', place);
      window.addEventListener('scroll', place, true);
    }

    function closePop() {
      if (openInstance !== instance) return;
      openInstance = null;
      document.removeEventListener('mousedown', onDocMouseDown, true);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('cm:modal-closed', closePop);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      pop.remove();
    }

    function toggle() {
      if (openInstance === instance) closePop();
      else openPop();
    }

    function onDocMouseDown(event) {
      if (el.contains(event.target) || pop.contains(event.target)) return;
      closePop();
    }

    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closePop();
      }
    }

    function place() {
      if (!pop.isConnected) return;
      if (window.innerWidth <= 640) {
        pop.classList.add('dp-sheet');
        pop.style.left = '';
        pop.style.top = '';
        return;
      }
      pop.classList.remove('dp-sheet');
      const rect = input.getBoundingClientRect();
      const width = pop.offsetWidth || 312;
      const height = pop.offsetHeight || 340;
      const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
      const below = rect.bottom + 6;
      const top = below + height > window.innerHeight - 8 ? Math.max(8, rect.top - height - 6) : below;
      pop.style.left = Math.round(left) + 'px';
      pop.style.top = Math.round(top) + 'px';
    }
  }

  CM.datepicker = { create: create };
})(typeof window !== 'undefined' ? window : globalThis);

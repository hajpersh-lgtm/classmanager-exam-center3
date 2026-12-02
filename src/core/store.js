/*
 * State store: single source of truth, atomic writes, rollback and change
 * notifications. All mutations are clone-validate-write operations so a failed
 * write never leaves a half-applied state in memory.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;
  const S = CM.schema;
  const M = CM.migrations;

  function createStore(adapter, options) {
    const opts = options || {};
    const key = opts.key || S.STORAGE_KEY;
    const listeners = [];
    let state = null;
    let ready = false;
    let notes = [];
    let loadError = null;
    let corruptBackupKey = null;

    function notify(reason) {
      listeners.forEach((fn) => {
        try {
          fn(state, reason || 'update');
        } catch (err) {
          if (root.console && root.console.error) root.console.error('listener failed', err);
        }
      });
    }

    function parseStored(raw) {
      if (raw == null || raw === '') return { value: null, corrupt: false };
      try {
        const parsed = JSON.parse(raw);
        return { value: U.isPlainObject(parsed) ? parsed : null, corrupt: !U.isPlainObject(parsed) };
      } catch (err) {
        return { value: null, corrupt: true };
      }
    }

    function preserveCorrupt(raw) {
      // Never overwrite unreadable data: move it aside so the user can still export it.
      const backupKey = key + '__corrupt_' + Date.now().toString(36);
      try {
        adapter.write(backupKey, raw);
        corruptBackupKey = backupKey;
      } catch (err) {
        /* storage may be full; the original key is left untouched below */
      }
      return backupKey;
    }

    function persist(next) {
      const json = JSON.stringify(next);
      const previous = adapter.read(key);
      try {
        adapter.write(key, json);
      } catch (err) {
        try {
          if (previous == null) adapter.remove(key);
          else adapter.write(key, previous);
        } catch (restoreErr) {
          /* best effort: the browser refused both writes */
        }
        const quota = CM.storage.isQuotaError(err);
        throw new U.AppError(
          quota ? 'STORAGE_QUOTA' : 'STORAGE_WRITE',
          quota
            ? 'فضای ذخیره‌سازی مرورگر پر شده است؛ داده‌ای ذخیره نشد. یک پشتیبان بگیرید و داده‌های قدیمی را پاک کنید.'
            : 'ذخیره‌سازی داده‌ها در مرورگر انجام نشد؛ تغییری اعمال نشد.',
          { cause: String(err && err.message) }
        );
      }
      const verify = adapter.read(key);
      if (verify !== json) {
        throw new U.AppError('STORAGE_VERIFY', 'نوشتن داده‌ها تأیید نشد؛ برای جلوگیری از از دست رفتن اطلاعات عملیات متوقف شد.');
      }
    }

    function init() {
      if (ready) return state;
      if (!adapter.available) {
        loadError = new U.AppError('STORAGE_UNAVAILABLE', 'ذخیره‌سازی محلی مرورگر در دسترس نیست. حالت مرور خصوصی یا محدودیت مرورگر را بررسی کنید.');
        state = S.emptyState();
        ready = true;
        return state;
      }
      const raw = adapter.read(key);
      const parsed = parseStored(raw);
      if (parsed.value) {
        const migrated = M.migrateState(parsed.value);
        state = migrated.state;
        notes = migrated.notes;
        ready = true;
        if (migrated.changed) {
          try {
            persist(state);
          } catch (err) {
            notes = notes.concat(['ذخیره نسخه به‌روزشده انجام نشد: ' + err.message]);
          }
        }
        return state;
      }

      if (parsed.corrupt) {
        preserveCorrupt(raw);
        loadError = new U.AppError(
          'STORAGE_CORRUPT',
          'داده‌های ذخیره‌شده خوانده نشد. نسخه اصلی در حافظه مرورگر نگهداری شد و برنامه با فضای کاری خالی شروع می‌شود.'
        );
      }

      const legacy = M.detectLegacy(adapter);
      if (legacy.found && !legacy.corrupt.length) {
        const migrated = M.migrateLegacy(M.readLegacy(adapter));
        state = migrated.state;
        notes = ['داده‌های نسخه ۰.۷.۰ به‌صورت خودکار منتقل شد.'].concat(migrated.warnings);
        ready = true;
        try {
          persist(state);
        } catch (err) {
          notes.push('انتقال داده‌ها ذخیره نشد: ' + err.message);
        }
        return state;
      }

      state = S.emptyState();
      if (legacy.corrupt.length) {
        loadError = new U.AppError(
          'LEGACY_CORRUPT',
          'بخشی از داده‌های نسخه قبلی خوانده نشد (' + legacy.corrupt.join('، ') + '). برای جلوگیری از حذف، بازیابی خودکار انجام نشد؛ می‌توانید یک فایل پشتیبان سالم وارد کنید.'
        );
        state.meta.legacyCorrupt = legacy.corrupt.slice();
        state.meta.legacyKeys = Object.keys(S.LEGACY_KEYS).map((k) => S.LEGACY_KEYS[k]);
      }
      ready = true;
      if (legacy.found || !loadError) {
        try {
          persist(state);
        } catch (err) {
          notes.push('ایجاد فضای کاری اولیه ذخیره نشد: ' + err.message);
        }
      }
      return state;
    }

    function getState() {
      if (!ready) init();
      return state;
    }

    /** Revision currently persisted by another tab, or null when unreadable. */
    function storedRevision() {
      const parsed = parseStored(adapter.read(key));
      return parsed.value ? Number(parsed.value.revision) || 0 : null;
    }

    /**
     * Another tab wrote the document since this one loaded it. Refusing the
     * write is the only safe option: continuing would silently discard that
     * tab's changes. The caller reloads and the user repeats the action.
     */
    function assertNoExternalChange(current) {
      const stored = storedRevision();
      if (stored != null && stored !== (Number(current.revision) || 0)) {
        throw new U.AppError(
          'CONFLICT',
          'داده‌ها در زبانه یا پنجره دیگری تغییر کرده است. برای جلوگیری از پاک شدن آن تغییرات، این عملیات انجام نشد؛ صفحه به‌روزرسانی می‌شود و می‌توانید دوباره تلاش کنید.'
        );
      }
    }

    /** Re-reads the document written by another tab and notifies listeners. */
    function reload() {
      const parsed = parseStored(adapter.read(key));
      if (!parsed.value) return false;
      state = M.migrateState(parsed.value).state;
      ready = true;
      notify('reload');
      return true;
    }

    /**
     * Applies `mutator` to a clone, validates the result, persists it and only
     * then swaps it into memory. Returns whatever the mutator returned.
     */
    function update(mutator, options2) {
      const o = options2 || {};
      const current = getState();
      assertNoExternalChange(current);
      const draft = U.deepClone(current);
      draft.revision = (Number(draft.revision) || 0) + 1;
      draft.updatedAt = U.nowIso();
      const result = mutator(draft);
      if (o.validate) {
        const errors = o.validate(draft) || [];
        if (errors.length) throw new U.AppError('VALIDATION', errors[0], { errors: errors });
      }
      persist(draft);
      state = draft;
      notify(o.reason || 'update');
      return result;
    }

    function replace(nextState, options2) {
      const o = options2 || {};
      const current = getState();
      assertNoExternalChange(current);
      const draft = M.ensureStateShape(U.deepClone(nextState));
      draft.revision = (Number(current.revision) || 0) + 1;
      draft.updatedAt = U.nowIso();
      if (o.validate) {
        const errors = o.validate(draft) || [];
        if (errors.length) throw new U.AppError('VALIDATION', errors[0], { errors: errors });
      }
      persist(draft);
      state = draft;
      notify(o.reason || 'replace');
      return state;
    }

    function subscribe(fn) {
      listeners.push(fn);
      return () => {
        const index = listeners.indexOf(fn);
        if (index >= 0) listeners.splice(index, 1);
      };
    }

    function exportRaw() {
      return adapter.read(key);
    }

    function getDiagnostics() {
      return {
        storage: adapter.kind,
        available: adapter.available,
        key: key,
        ready: ready,
        loadError: loadError,
        notes: notes.slice(),
        corruptBackupKey: corruptBackupKey,
        bytes: (exportRaw() || '').length
      };
    }

    return {
      init: init,
      getState: getState,
      update: update,
      replace: replace,
      reload: reload,
      subscribe: subscribe,
      exportRaw: exportRaw,
      getDiagnostics: getDiagnostics,
      getRevision: function () {
        return Number(getState().revision) || 0;
      },
      adapter: adapter
    };
  }

  CM.createStore = createStore;

  if (typeof module !== 'undefined' && module.exports) module.exports = createStore;
})(typeof window !== 'undefined' ? window : globalThis);

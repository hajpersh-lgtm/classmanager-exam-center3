/*
 * Replaceable authentication/authorization module.
 *
 * IMPORTANT: the standalone release has no server. Teacher access is an open
 * demonstration session; student sign-in by school code + optional PIN is a
 * local classroom convenience, NOT production authentication. Passwords are
 * never stored in plain text: PINs are hashed with PBKDF2-SHA256 when WebCrypto
 * is available. A future backend replaces this module entirely.
 */
(function (root) {
  'use strict';
  const CM = (root.CM = root.CM || {});
  const U = CM.util;

  const SESSION_KEY = 'cmec_student_session_v1';
  const PBKDF2_ITERATIONS = 120000;

  function createAuth(win) {
    const storage = (() => {
      try {
        const s = win && win.sessionStorage;
        const probe = '__cmec_session_probe__';
        s.setItem(probe, '1');
        s.removeItem(probe);
        return s;
      } catch (err) {
        return null;
      }
    })();
    let studentId = null;
    try {
      studentId = storage ? storage.getItem(SESSION_KEY) : null;
    } catch (err) {
      studentId = null;
    }

    function isTeacher() {
      // Standalone demonstration mode: the teacher workspace is open on this
      // device. This is deliberately NOT a security boundary.
      return true;
    }

    function requireTeacher() {
      if (!isTeacher()) U.fail('FORBIDDEN', 'دسترسی معلم لازم است.');
      return true;
    }

    function getStudentId() {
      return studentId;
    }

    function setStudent(id) {
      studentId = id || null;
      try {
        if (!storage) return;
        if (studentId) storage.setItem(SESSION_KEY, studentId);
        else storage.removeItem(SESSION_KEY);
      } catch (err) {
        /* session storage may be unavailable; the in-memory value still works */
      }
    }

    function canActAsStudent(id) {
      if (!studentId) return true; // teacher/demo context
      return String(studentId) === String(id);
    }

    function requireStudent(id) {
      if (!canActAsStudent(id)) U.fail('FORBIDDEN', 'این عملیات برای دانش‌آموز دیگری مجاز نیست.');
      return true;
    }

    function subtle() {
      return root.crypto && root.crypto.subtle ? root.crypto.subtle : null;
    }

    function toBase64(bytes) {
      let binary = '';
      bytes.forEach((b) => {
        binary += String.fromCharCode(b);
      });
      return root.btoa ? root.btoa(binary) : Buffer.from(bytes).toString('base64');
    }

    function fromBase64(text) {
      if (root.atob) {
        const binary = root.atob(text);
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
        return out;
      }
      return new Uint8Array(Buffer.from(text, 'base64'));
    }

    async function hashPin(pin, saltText) {
      const s = subtle();
      if (!s) return null;
      const enc = new TextEncoder();
      const salt = saltText ? fromBase64(saltText) : root.crypto.getRandomValues(new Uint8Array(16));
      const keyMaterial = await s.importKey('raw', enc.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
      const bits = await s.deriveBits(
        { name: 'PBKDF2', salt: salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
        keyMaterial,
        256
      );
      return { hash: toBase64(new Uint8Array(bits)), salt: toBase64(salt) };
    }

    /**
     * Fails closed: without a stored hash and salt there is nothing to verify
     * against, so the attempt is rejected instead of being accepted. An empty
     * PIN is never a valid credential.
     */
    async function verifyPin(pin, hash, salt) {
      if (!hash || !salt) return false;
      if (pin == null || String(pin).length === 0) return false;
      const result = await hashPin(pin, salt);
      if (!result) return false;
      return result.hash === hash;
    }

    return {
      isTeacher,
      requireTeacher,
      getStudentId,
      setStudent,
      canActAsStudent,
      requireStudent,
      hashPin,
      verifyPin,
      supportsPin: function () {
        return !!subtle();
      }
    };
  }

  CM.createAuth = createAuth;
  CM.authDefaults = { SESSION_KEY, PBKDF2_ITERATIONS };

  if (typeof module !== 'undefined' && module.exports) module.exports = createAuth;
})(typeof window !== 'undefined' ? window : globalThis);

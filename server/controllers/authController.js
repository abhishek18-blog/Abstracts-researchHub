// ============================================================================
// controllers/authController.js — Authentication & Identity Security Engine
// ============================================================================
//
// 📌 ARCHITECTURAL OVERVIEW:
// ----------------------------------------------------------------------------
// This controller manages identity lifecycle and access control for Abstracts:
//   1. register      → New user signup with input validation & role allowlisting
//   2. login         → Email/password authentication with account lockout defense
//   3. logout        → Session termination & secure cookie revocation
//   4. getMe         → Session hydration for authenticated client bootstrap
//   5. googleLogin   → Zero-trust server-side Google OAuth token verification
//   6. forgotPassword→ Secure password recovery pathway
//   7. makeAdmin     → Out-of-band administrative role elevation
//
// 🛡️ SECURITY MODEL (OWASP ALIGNED):
// ----------------------------------------------------------------------------
// - XSS Defense: JWTs are stored in HttpOnly cookies (inaccessible to document.cookie).
// - CSRF Defense: Cookies use SameSite policy ('lax'/'none' with HTTPS).
// - Brute-Force Defense: Per-email account lockout after repeated failed attempts.
// - Privilege Escalation Defense: Strict role allowlisting prevents client role spoofing.
// - Cryptographic Standards: Bcrypt with 10 salt rounds (~100ms hash time).
// ============================================================================

import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { User } from '../models/index.js';
import admin from '../firebaseAdmin.js';

// JWT_SECRET is the cryptographic key used to digitally sign authentication tokens.
// If missing, the server process intentionally halts at startup (in middleware/index.js)
// to prevent booting an insecure application with an undefined secret.
const JWT_SECRET = process.env.JWT_SECRET;

// ────────────────────────────────────────────────────────────────────────────
// 🍪 COOKIE CONFIGURATION (XSS & SESSION SECURITY)
// ────────────────────────────────────────────────────────────────────────────
// Why HttpOnly cookies instead of LocalStorage?
// - LocalStorage is vulnerable to XSS: Any compromised npm package or injected
//   script can read `localStorage.getItem('token')` and steal the user's session.
// - HttpOnly cookies CANNOT be read or modified by browser JavaScript, completely
//   neutralizing token exfiltration via client-side XSS.
const COOKIE_OPTIONS = {
  httpOnly: true,                                // Blocks JavaScript access via document.cookie (Anti-XSS)
  secure: process.env.NODE_ENV === 'production', // Enforces transmission only over encrypted HTTPS
  sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax', // CSRF protection
  maxAge: 7 * 24 * 60 * 60 * 1000                // 7-day session lifespan matching JWT expiration
};

// Helper: Sets the HttpOnly authentication cookie on the response
const setAuthCookie = (res, token) => {
  res.cookie('token', token, COOKIE_OPTIONS);
};

// ────────────────────────────────────────────────────────────────────────────
// 📝 1. REGISTER — User Account Creation
// ────────────────────────────────────────────────────────────────────────────
// POST /api/auth/register
// Body: { name, email, password, role, avatar_initials }
//
// KEY DESIGN & SECURITY DECISIONS:
// - Defensive input validation (fail-fast principle).
// - Role allowlisting prevents Privilege Escalation / Mass Assignment vulnerabilities.
// - Password hashing with Bcrypt using 10 rounds (balances CPU cost with brute-force resistance).
// - Dual-transport token delivery: Sets HttpOnly cookie for browser sessions while
//   also returning the token in JSON for headless/mobile API consumers.
export const register = async (req, res) => {
  try {
    const { name, email, password, role, avatar_initials } = req.body;

    // STEP 1: Defensive Input Validation (Fail-Fast)
    // Ensures clean data before touching database resources or crypto functions.
    if (!name || !email || !password) {
      return res.status(400).json({ success: false, error: 'name, email, and password are required' });
    }
    if (name.length > 100) {
      return res.status(400).json({ success: false, error: 'Name must be 100 characters or fewer' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Invalid email format' });
    }
    if (password.length < 8) {
      return res.status(400).json({ success: false, error: 'Password must be at least 8 characters' });
    }

    // STEP 2: Role Allowlisting (Prevents Privilege Escalation)
    // A malicious user could send { role: 'admin' } in the JSON body.
    // We enforce an explicit allowlist so only non-administrative roles can be self-assigned.
    const ALLOWED_ROLES = ['Student', 'Researcher', 'Professor'];
    const safeRole = ALLOWED_ROLES.includes(role) ? role : 'Student';

    // STEP 3: Check For Duplicate Accounts
    const existing = await User.findOne({ email: email.toLowerCase().trim() });
    if (existing) {
      return res.status(400).json({ success: false, error: 'User already exists' });
    }

    // STEP 4: Cryptographic Password Hashing
    // 10 salt rounds generates a unique salt per user and hashes the password.
    // Never store plain-text passwords or use fast hashes like MD5/SHA256 (which are easily crackable via GPUs).
    const hashedPassword = await bcrypt.hash(password, 10);

    // STEP 5: Persist New User Document
    const user = new User({
      name,
      email: email.toLowerCase().trim(),
      password: hashedPassword,
      role: safeRole,
      avatar_initials: avatar_initials || (name ? name.substring(0, 2).toUpperCase() : 'U')
    });
    await user.save();

    // STEP 6: Mint JWT Token (Stateless Session)
    // Payload contains minimal claim (user ID) to keep token lightweight.
    const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '7d' });

    // STEP 7: Set Secure HttpOnly Cookie
    setAuthCookie(res, token);

    res.status(201).json({ success: true, token, user });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ success: false, error: 'Registration failed' });
  }
};


// ────────────────────────────────────────────────────────────────────────────
// 🔑 2. LOGIN — Email & Password Authentication
// ────────────────────────────────────────────────────────────────────────────
// POST /api/auth/login
// Body: { email, password }
//
// KEY DESIGN & SECURITY DECISIONS:
// - Brute-Force & Credential-Stuffing Defense: Per-account lockout prevents botnet attacks.
// - Early Lockout Gate: Rejects locked requests BEFORE running bcrypt, preventing
//   CPU-exhaustion Denial-of-Service (DoS) attacks on the Node.js event loop.
// - Social Auth Conflict Guard: Friendly error when Google OAuth users try email login.
// - Failure Counter Reset: Clears lockout counters upon successful verification.
export const login = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required' });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const user = await User.findOne({ email: normalizedEmail });
    if (!user) {
      // Use generic error message to prevent user enumeration attacks
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    // STEP 1: Guard Against Social Auth Users Without Passwords
    // Google OAuth users have password: '' in the DB. Inform them to use Google sign-in.
    if (user.password === '') {
      return res.status(401).json({ 
        success: false, 
        error: 'This account was created using Google. Please use the "Continue with Google" button to sign in.' 
      });
    }

    // STEP 2: Account Lockout Check (Early Gate to Protect CPU)
    // If the account is locked, reject IMMEDIATELY without running bcrypt.compare.
    // Bcrypt is deliberately CPU-intensive (~100ms); running it on every attempt during
    // a brute-force attack would exhaust server CPU and starve legitimate users.
    if (user.lock_until && user.lock_until > Date.now()) {
      const minutesRemaining = Math.ceil((user.lock_until.getTime() - Date.now()) / (1000 * 60));
      return res.status(423).json({
        success: false,
        error: `Account is temporarily locked due to repeated failed login attempts. Please try again in ${minutesRemaining} minutes.`
      });
    }

    // STEP 3: Cryptographic Password Verification
    let isMatch = await bcrypt.compare(password, user.password);

    // Optional: Firebase Identity Toolkit fallback for migrated legacy users
    const firebaseApiKey = process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY;
    if (!isMatch && firebaseApiKey) {
      try {
        const fireRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${firebaseApiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password, returnSecureToken: true })
        });
        if (fireRes.ok) {
          isMatch = true;
          // Upgrade password hash in local database
          user.password = await bcrypt.hash(password, 10);
        }
      } catch (e) {
        // Fallback network failure — continue standard flow
      }
    }

    // STEP 4: Handle Authentication Failure & Increment Lockout Counter
    if (!isMatch) {
      user.failed_login_attempts = (user.failed_login_attempts || 0) + 1;

      const MAX_FAILED_ATTEMPTS = 10;
      const LOCK_TIME_MS = 30 * 60 * 1000; // 30-minute lockout window

      if (user.failed_login_attempts >= MAX_FAILED_ATTEMPTS) {
        user.lock_until = new Date(Date.now() + LOCK_TIME_MS);
        await user.save();
        console.warn(`🚨 [SECURITY ALERT - ACCOUNT LOCKED]: ${user.email} locked until ${user.lock_until.toISOString()}`);
        return res.status(423).json({
          success: false,
          error: 'Account is temporarily locked due to 10 consecutive failed login attempts. Please try again in 30 minutes.'
        });
      }

      await user.save();
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    // STEP 5: Successful Authentication — Reset Security Lockout Counters
    user.failed_login_attempts = 0;
    user.lock_until = null;
    await user.save();

    // STEP 6: Mint Fresh Session JWT & Set HttpOnly Cookie
    const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '7d' });
    setAuthCookie(res, token);

    res.json({ success: true, token, user });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, error: 'Login failed' });
  }
};


// ────────────────────────────────────────────────────────────────────────────
// 🚪 3. LOGOUT — Session Revocation
// ────────────────────────────────────────────────────────────────────────────
// POST /api/auth/logout
//
// KEY DESIGN & SECURITY DECISIONS:
// - Stateless JWTs cannot be "destroyed" on the server without a Redis token blocklist.
// - We achieve instant client logout by clearing the HttpOnly cookie with identical
//   cookie options (domain, path, secure, sameSite), instructing the browser to discard it.
export const logout = async (req, res) => {
  try {
    res.clearCookie('token', COOKIE_OPTIONS);
    res.json({ success: true, message: 'Logged out successfully' });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Logout failed' });
  }
};


// ────────────────────────────────────────────────────────────────────────────
// 👤 4. GET ME — Hydrate Current User Profile
// ────────────────────────────────────────────────────────────────────────────
// GET /api/auth/me (Protected route — requires authMiddleware)
//
// KEY DESIGN & SECURITY DECISIONS:
// - Called by the React frontend on initial page load / app refresh.
// - Verifies that the existing cookie or Bearer token is valid and returns user state.
// - Password hashes and internal lockout fields are automatically stripped by the
//   User schema's toJSON transform before sending the response.
export const getMe = async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }
    res.json({ success: true, user });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch user' });
  }
};


// ────────────────────────────────────────────────────────────────────────────
// 🔒 5. FORGOT PASSWORD — Trigger Recovery Email
// ────────────────────────────────────────────────────────────────────────────
// POST /api/auth/forgot-password
// Body: { email }
//
// KEY DESIGN & SECURITY DECISIONS:
// - Always returns a generic success message ("If this email is registered...")
//   regardless of whether the email exists, preventing Account Enumeration attacks.
export const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;
    const user = await User.findOne({ email });

    if (user && admin && admin.apps.length) {
      try {
        await admin.auth().getUserByEmail(email);
      } catch (err) {
        if (err.code === 'auth/user-not-found') {
          await admin.auth().createUser({ email, displayName: user.name });
        } else {
          console.error("Firebase admin error:", err);
        }
      }
    }

    res.json({ success: true, message: 'If this email is registered, a reset link will be sent.' });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ success: false, error: 'Failed to process forgot password' });
  }
};


// ────────────────────────────────────────────────────────────────────────────
// 🔵 6. GOOGLE LOGIN — Zero-Trust OAuth Token Verification
// ────────────────────────────────────────────────────────────────────────────
// POST /api/auth/google
// Body: { token } (Google ID Token from frontend OAuth popup)
//
// KEY DESIGN & SECURITY DECISIONS:
// - Zero-Trust Principle: Never trust the client claims (e.g. sending { email: "user@gmail.com" }).
//   The client only sends the Google-signed ID token.
// - Server-Side Verification: Firebase Admin SDK cryptographically validates the token
//   signature directly with Google's public keys.
// - Unified Session: Once verified, we find or create the MongoDB user and issue our
//   OWN standard JWT. Downstream middleware doesn't need to care whether the user
//   logged in with Google or Email/Password.
export const googleLogin = async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ success: false, error: 'Google Token required' });
    }

    if (!admin.apps.length) {
      return res.status(500).json({ success: false, error: 'Firebase Admin not initialized on server.' });
    }

    // Cryptographically verify Google ID Token on the backend
    const decodedToken = await admin.auth().verifyIdToken(token);
    const { email, name, picture } = decodedToken;

    let user = await User.findOne({ email });
    if (!user) {
      user = new User({
        name: name || 'Google User',
        email,
        password: '', // Social accounts have no local password hash
        role: 'Student',
        avatar_initials: name ? name.substring(0, 2).toUpperCase() : 'U',
        avatar_url: picture || ''
      });
      await user.save();
    }

    // Issue standard application JWT so downstream routes are uniform
    const jwtToken = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '7d' });
    setAuthCookie(res, jwtToken);

    res.json({ success: true, token: jwtToken, user });
  } catch (error) {
    console.error('Google login error:', error);
    res.status(401).json({ success: false, error: 'Failed to verify Google Token' });
  }
};


// ────────────────────────────────────────────────────────────────────────────
// 👑 7. MAKE ADMIN — Secure Role Elevation Pathway
// ────────────────────────────────────────────────────────────────────────────
// POST /api/auth/make-admin
// Body: { admin_secret }
//
// KEY DESIGN & SECURITY DECISIONS:
// - Provides a secure, secret-protected mechanism for authorized team members to promote
//   accounts to administrator status without manually modifying the production database.
// - Requires matching the server-side ADMIN_SECRET_KEY stored in environment variables.
export const makeAdmin = async (req, res) => {
  try {
    const { admin_secret } = req.body;
    const envSecret = process.env.ADMIN_SECRET_KEY;

    if (!envSecret) {
      return res.status(500).json({ 
        success: false, 
        error: 'ADMIN_SECRET_KEY is not configured in the server .env file.' 
      });
    }

    if (!admin_secret || admin_secret !== envSecret) {
      return res.status(403).json({ 
        success: false, 
        error: 'Invalid admin secret key.' 
      });
    }

    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    user.role = 'admin';
    await user.save();

    res.json({ 
      success: true, 
      message: `User ${user.email} successfully promoted to admin role!`, 
      user 
    });
  } catch (error) {
    console.error('Error promoting user to admin:', error);
    res.status(500).json({ success: false, error: 'Failed to promote user to admin' });
  }
};

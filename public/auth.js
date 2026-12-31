// auth.js - Firebase Authentication Module
class FirebaseAuth {
    constructor() {
        this.user = null;
        this.session = null;
        this.loading = true;
        this.error = null;
        this.listeners = [];
        this._auth = null;

        // Initialize Firebase app using server-injected credentials
        const apiKey = window.FIREBASE_API_KEY || '';
        const authDomain = window.FIREBASE_AUTH_DOMAIN || '';
        const projectId = window.FIREBASE_PROJECT_ID || '';

        if (!apiKey || !authDomain) {
            console.error('Missing Firebase credentials. Please set FIREBASE_API_KEY and FIREBASE_AUTH_DOMAIN.');
            this.loading = false;
            return;
        }

        if (typeof firebase === 'undefined') {
            console.error('Firebase library not loaded. Make sure the Firebase SDK is included before this script.');
            this.loading = false;
            return;
        }

        try {
            // Initialize app only once
            let app;
            if (!firebase.apps || !firebase.apps.length) {
                app = firebase.initializeApp({ apiKey, authDomain, projectId });
            } else {
                app = firebase.apps[0];
            }
            this._auth = firebase.auth(app);
            this.init();
        } catch (error) {
            console.error('Error initializing Firebase:', error);
            this.loading = false;
        }
    }

    async getToken() {
        if (!this.user) return null;
        return this.user.getIdToken();
    }

    async getAccountRole() {
        const token = await this.getToken();
        if (!token) throw new Error('Not authenticated');
        const response = await fetch('/api/account/role', {
            headers: { 'Authorization': 'Bearer ' + token },
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not load account role');
        // On the instructor list, or on a course's staff.
        this.canBeInstructor = data.can_be_instructor === true;
        return data.role;
    }

    async setAccountRole(role) {
        const token = await this.getToken();
        if (!token) throw new Error('Not authenticated');
        const response = await fetch('/api/account/role', {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token,
            },
            body: JSON.stringify({ role }),
        });
        const data = await response.json();
        if (!response.ok) {
            const error = new Error(data.error || 'Could not save account role');
            error.code = data.code;
            error.requested = data.requested === true;
            throw error;
        }
        if (role === 'student') {
            try {
                await this.registerStudent();
            } catch (e) {
                console.warn('Could not register student in Firestore:', e);
            }
        }
        return data.role;
    }

    // Asks an admin to add this account to the instructor list.
    async requestInstructorAccess(note) {
        const token = await this.getToken();
        if (!token) throw new Error('Not authenticated');
        const response = await fetch('/api/account/role', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
            body: JSON.stringify({ note }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not send your request. Please try again.');
        return data;
    }

    async registerStudent() {
        const token = await this.getToken();
        if (!token || !this.user) throw new Error('Not authenticated');
        const response = await fetch('/api/reminders/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
            body: JSON.stringify({ display_name: this.user.displayName || '' }),
        });
        if (!response.ok) {
            const data = await response.json();
            throw new Error(data.error || 'Could not register student');
        }
    }

    init() {
        this._auth.onAuthStateChanged(async (user) => {
            this.user = user;
            this.session = user ? { user } : null;
            if (user) {
                try {
                    if (await this.getAccountRole() !== 'student') {
                        this.loading = false;
                        this.notifyListeners();
                        return;
                    }
                    const token = await user.getIdToken();
                    await fetch('/api/reminders/register', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
                        body: JSON.stringify({ display_name: user.displayName || '' }),
                    });
                } catch (e) {
                    console.warn('Could not register user in Firestore:', e);
                }
            }
            this.loading = false;
            this.notifyListeners();
        }, (error) => {
            console.error('Auth state error:', error);
            this.error = error;
            this.loading = false;
            this.notifyListeners();
        });
    }

    // Subscribe to auth state changes
    onAuthStateChange(callback) {
        this.listeners.push(callback);
        // Immediately call with current state
        callback(this.user, this.session, this.loading);
        return () => {
            this.listeners = this.listeners.filter(l => l !== callback);
        };
    }

    notifyListeners() {
        this.listeners.forEach(callback => {
            callback(this.user, this.session, this.loading);
        });
    }

    async signUp(email, password) {
        if (!this._auth) return { data: null, error: { message: 'Firebase not initialized' } };
        this.loading = true;
        this.error = null;
        try {
            const result = await this._auth.createUserWithEmailAndPassword(email, password);
            this.loading = false;
            this.notifyListeners();
            return { data: result, error: null };
        } catch (error) {
            console.error('Sign up error:', error);
            this.error = error;
            this.loading = false;
            this.notifyListeners();
            return { data: null, error };
        }
    }

    async signIn(email, password) {
        if (!this._auth) {
            return { data: null, error: { message: 'Firebase not initialized' } };
        }
        this.loading = true;
        this.error = null;
        try {
            const result = await this._auth.signInWithEmailAndPassword(email, password);
            this.loading = false;
            this.notifyListeners();
            return { data: result, error: null };
        } catch (error) {
            console.error('Sign in error:', error);
            this.error = error;
            this.loading = false;
            this.notifyListeners();
            return { data: null, error };
        }
    }

    async signOut() {
        if (!this._auth) return { error: { message: 'Firebase not initialized' } };
        this.loading = true;
        this.error = null;
        try {
            await this._auth.signOut();
            this.loading = false;
            this.notifyListeners();
            return { error: null };
        } catch (error) {
            console.error('Sign out error:', error);
            this.error = error;
            this.loading = false;
            this.notifyListeners();
            return { error };
        }
    }

    async signInWithGoogle() {
        if (!this._auth) {
            const error = { message: 'Firebase not initialized' };
            this.error = error;
            this.loading = false;
            this.notifyListeners();
            return { data: null, error };
        }
        this.loading = true;
        this.error = null;
        try {
            const provider = new firebase.auth.GoogleAuthProvider();
            const result = await this._auth.signInWithPopup(provider);
            this.loading = false;
            this.notifyListeners();
            return { data: result, error: null };
        } catch (error) {
            const benignCodes = ['auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/popup-blocked'];
            const isBenign = benignCodes.includes(error.code);
            if (!isBenign) {
                console.error('Google sign in error:', error);
                this.error = error;
            }
            this.loading = false;
            this.notifyListeners();
            return { data: null, error: isBenign ? null : error };
        }
    }

    get isAuthenticated() {
        return !!this.user;
    }
}

// Create the global auth instance
let auth;

if (typeof window !== 'undefined' && window.FIREBASE_API_KEY && window.FIREBASE_AUTH_DOMAIN) {
    try {
        auth = new FirebaseAuth();
    } catch (error) {
        console.error('Error creating FirebaseAuth instance:', error);
        auth = new FirebaseAuth();
    }
} else {
    console.warn('Firebase credentials not available when auth.js loaded. Check server injection timing.');
    auth = new FirebaseAuth();
}

// Export auth globally
if (typeof window !== 'undefined') {
    window.auth = auth;
}
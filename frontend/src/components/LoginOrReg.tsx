import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { GoogleLogin } from '../utils/authHelpers';
import { useAuth } from '../hooks/useAuth';

const Logo = () => (
  <svg viewBox="0 0 32 32" fill="none" className="w-10 h-10">
    <rect width="32" height="32" rx="9" fill="url(#auth-logo-gradient)" />
    <path
      d="M13.5 18.5l5-5m-2-2a3.5 3.5 0 0 1 5 5l-2 2a3.5 3.5 0 0 1-5-5m-4 4a3.5 3.5 0 0 1 5 5l-2-2a3.5 3.5 0 0 1 5 5"
      stroke="#0b0b10"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <defs>
      <linearGradient id="auth-logo-gradient" x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
        <stop stopColor="#c4b5fd" />
        <stop offset="1" stopColor="#8b5cf6" />
      </linearGradient>
    </defs>
  </svg>
);

const GoogleLogo = () => (
  <svg viewBox="0 0 24 24" className="w-5 h-5" aria-hidden="true">
    <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.79c-.98.66-2.3 1.06-3.71 1.06-2.86 0-5.29-1.9-6.16-4.53H2.18v3.05C3.91 20.55 7.7 23 12 23z" fill="#34A853" />
    <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18A11 11 0 0 0 1 12c0 1.77.43 3.44 1.18 4.93l3.66-2.84z" fill="#FBBC05" />
    <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.91 3.45 2.18 7.07l3.66 2.84c.87-2.63 3.3-4.53 6.16-4.53z" fill="#EA4335" />
    <path d="M12 23c4.08 0 7.5-1.35 10-3.66l-3.66-2.84c-1.02.66-2.33 1.06-3.71 1.06-1.41 0-2.73-.4-3.71-1.06l-3.57 2.79C9.5 21.55 10.63 23 12 23z" fill="#4285F4" />
  </svg>
);

export default function LoginOrReg() {
  const { user, register, linkPassword, logout } = useAuth();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<{ username?: string; password?: string; global?: string }>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const isDeviceOnly = user?.kind === 'device';
  const isLinked = !!user && user.kind !== 'device';

  const validate = (): boolean => {
    const newErrors: { username?: string; password?: string } = {};
    if (!username.trim()) newErrors.username = 'Username is required';
    if (!password.trim()) newErrors.password = 'Password is required';
    else if (password.length < 8) newErrors.password = 'Password must be at least 8 characters';
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!validate()) return;
    setIsSubmitting(true);
    try {
      if (isDeviceOnly) {
        await linkPassword(username, password);
      } else {
        await register(username, password);
      }
      setUsername('');
      setPassword('');
      navigate('/dashboard');
    } catch (error: unknown) {
      if (error instanceof Error) setErrors({ global: error.message });
      setIsSubmitting(false);
    }
  };

  const handleGoogle = async () => {
    setIsSubmitting(true)
    try {
      await GoogleLogin()
    } catch {
      setErrors({ global: "Error logging in with Google" })
      setIsSubmitting(false)
    }
  }

  const handleDetach = async () => {
    await logout();
    // Next visit creates a fresh device identity; stay on this page to log in.
    window.location.reload();
  };

  const handleChange = (field: 'username' | 'password', value: string) => {
    if (field === 'username') setUsername(value);
    if (field === 'password') setPassword(value);
    if (errors[field]) setErrors((prev) => ({ ...prev, [field]: undefined }));
  };

  return (
    <div className="min-h-[calc(100vh-80px)] flex items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <div className="flex flex-col items-center text-center mb-6">
          <Logo />
          <h1 className="mt-4 text-2xl font-semibold text-text">Welcome to Linking</h1>
          <p className="mt-1 text-sm text-text-soft">
            {isLinked
              ? `Synced as ${user.username} — your resources follow you across devices.`
              : isDeviceOnly
                ? 'You\'re already saving on this device. Link an account to sync across devices — clearing this browser\'s data would otherwise lose access.'
                : 'Sign in or create an account to start saving your links.'}
          </p>
        </div>

        <div className="card p-6">
          {isLinked ? (
            <div className="flex flex-col gap-4">
              <button type="button" className="btn btn-primary w-full" onClick={() => navigate('/dashboard')}>
                Go to your resources
              </button>
              <button type="button" className="btn btn-ghost w-full" onClick={handleDetach}>
                Detach this device
              </button>
              <p className="text-xs text-text-soft text-center">
                Detaching clears this browser&apos;s session. Log in again to reconnect.
              </p>
            </div>
          ) : (
            <>
              <form onSubmit={handleSubmit} className="flex flex-col gap-4" noValidate autoComplete='on'>
                <div>
                  <label htmlFor="username" className="block text-xs font-medium text-text-soft mb-1.5">
                    Username
                  </label>
                  <input
                    type="text"
                    id="username"
                    value={username}
                    onChange={(e) => handleChange('username', e.target.value)}
                    placeholder="e.g., jdoe"
                    className={`input ${errors.username || errors.global ? 'input-error' : ''}`}
                    autoComplete="username"
                  />
                  {errors.username && (
                    <p className="mt-1 text-xs text-danger">{errors.username}</p>
                  )}
                </div>

                <div>
                  <label htmlFor="password" className="block text-xs font-medium text-text-soft mb-1.5">
                    Password
                  </label>
                  <input
                    type="password"
                    id="password"
                    value={password}
                    onChange={(e) => handleChange('password', e.target.value)}
                    placeholder={isDeviceOnly ? 'Choose a password for syncing' : 'At least 8 characters'}
                    className={`input ${errors.password || errors.global ? 'input-error' : ''}`}
                    autoComplete={isDeviceOnly ? 'new-password' : 'current-password'}
                  />
                  {errors.password && (
                    <p className="mt-1 text-xs text-danger">{errors.password}</p>
                  )}
                </div>

                {errors.global && (
                  <div className="text-xs text-danger bg-danger/10 border border-danger/20 rounded-lg px-3 py-2">
                    {errors.global}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="btn btn-primary w-full"
                >
                  {isSubmitting ? 'Working…' : isDeviceOnly ? 'Link username & password' : 'Continue'}
                </button>
              </form>

              <div className="relative my-4">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-border" />
                </div>
                <div className="relative flex justify-center text-xs">
                  <span className="bg-bg-elevated px-2 text-text-soft text-xs font-medium">or</span>
                </div>
              </div>

              <button
                type="button"
                className="btn btn-primary w-full mt-4"
                onClick={handleGoogle}
              >
                <GoogleLogo />
                {isDeviceOnly ? 'Link Google to sync' : 'Continue with Google'}
              </button>

              {isDeviceOnly && (
                <button type="button" className="btn btn-ghost w-full mt-3" onClick={() => navigate('/dashboard')}>
                  Keep using this device only
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

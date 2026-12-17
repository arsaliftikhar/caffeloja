/**
 * Persists only minimal non-sensitive UI session fields in browser localStorage.
 * Full account profile data is kept in memory only via /api/auth/me.
 */
export function saveCachedUser(user) {
  if (typeof window === 'undefined') return;
  if (!user) {
    localStorage.removeItem('caffeloja_user');
    return;
  }

  const safeSummary = {
    id: user.id || user._id || '',
    name: user.name || '',
    email: user.email || '',
    role: user.role || 'member',
    referralCode: user.referralCode || '',
  };

  localStorage.setItem('caffeloja_user', JSON.stringify(safeSummary));
}

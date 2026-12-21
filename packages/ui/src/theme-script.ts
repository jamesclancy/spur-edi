export const STORAGE_KEY = 'spur-theme';
export const DARK_QUERY = '(prefers-color-scheme: dark)';

/**
 * Inline script for <head> that applies the theme before first paint, so a dark-mode user never
 * sees a light flash. It repeats `applyTheme` because it runs before any bundle loads.
 */
export const themeScript = `(function(){try{var c=localStorage.getItem('${STORAGE_KEY}');var d=c==='dark'||(c!=='light'&&matchMedia('${DARK_QUERY}').matches);document.documentElement.classList.toggle('dark',d);document.documentElement.style.colorScheme=d?'dark':'light'}catch(e){}})()`;

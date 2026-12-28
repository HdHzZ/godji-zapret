(() => {
    const storageKey = 'godji.theme';
    const root = document.documentElement;
    try { root.dataset.theme = localStorage.getItem(storageKey) === 'light' ? 'light' : 'dark'; }
    catch { root.dataset.theme = 'dark'; }

    document.addEventListener('DOMContentLoaded', () => {
        const options = document.querySelectorAll('input[name="theme"]');
        for (const option of options) {
            option.checked = root.dataset.theme === option.value;
            option.addEventListener('change', () => {
                if (!option.checked) return;
                root.dataset.theme = option.value;
                try { localStorage.setItem(storageKey, option.value); } catch {}
            });
        }
    });
})();


import cache   from 'fn/cache.js';
import get     from 'fn/get.js';
import { log } from './log.js';

export default cache(function requestData(url) {
    if (globalThis.DEBUG) { log('Loading', 'data', url); }

    return url.slice(-3) === '.js' ?
        // Import JS module
        import(url).then(get('default')) :
        // Fetch JSON
        fetch(url, {
            mode: 'cors',
            credentials: 'omit'
        })
        .then((response) => {
            if (!response.ok) throw new Error('HTTP ' + response.status + ' loading ' + url);
            return response.json();
        }) ;
});

/** Keep concurrent startup calls single-flight, but release the guard after failure. */
export function createRetryableBoot(initialize, onError) {
    let booted = false;
    let bootPromise = null;
    return function boot() {
        if (booted) return Promise.resolve(true);
        if (bootPromise) return bootPromise;
        bootPromise = Promise.resolve()
            .then(initialize)
            .then(() => {
                booted = true;
                return true;
            }, (error) => {
                onError(error);
                return false;
            })
            .finally(() => { bootPromise = null; });
        return bootPromise;
    };
}

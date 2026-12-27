/**
  BardBoard - A DiscordJS bot soundboard
  Copyright (C) 2024 Giovanbattista Abbate

  This program is free software: you can redistribute it and/or modify
  it under the terms of the GNU General Public License as published by
  the Free Software Foundation, either version 3 of the License, or
  (at your option) any later version.

  This program is distributed in the hope that it will be useful,
  but WITHOUT ANY WARRANTY; without even the implied warranty of
  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
  GNU General Public License for more details.

  You should have received a copy of the GNU General Public License
  along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/
const LATEST = 10;

// Listens to a Google Firestore collection, which sends new events as they happen.
// Each document needs `sound` (text) and `at` (a server timestamp).
// It connects without an account, so the database's rules must allow reading the collection.
function createFirestoreSource(env, { loadSdk = loadFirebase } = {}) {
  const projectId = String(env.EVENTS_FIRESTORE_PROJECT || '').trim();
  const collectionPath = String(env.EVENTS_FIRESTORE_COLLECTION || '').trim();
  if (!projectId) throw new Error('EVENTS_FIRESTORE_PROJECT is not set');
  if (!collectionPath) throw new Error('EVENTS_FIRESTORE_COLLECTION is not set');
  if (collectionPath.split('/').length % 2 === 0) {
    throw new Error('EVENTS_FIRESTORE_COLLECTION must be the path of a collection, not a document');
  }
  let sdk = null;
  let app = null;
  let db = null;
  let unsubscribe = null;
  let retry = null;

  function listen(onEvents, onError) {
    let started = false;
    const latest = sdk.query(sdk.collection(db, collectionPath), sdk.orderBy('at', 'desc'), sdk.limit(LATEST));
    unsubscribe = sdk.onSnapshot(latest, snapshot => {
      const added = snapshot.docChanges().filter(change => change.type === 'added').reverse();
      if (started && added.length) {
        onEvents(added.map(({ doc }) => ({ id: doc.id, sound: doc.get('sound'), at: doc.get('at')?.toMillis?.() })));
      }
      started = true;
    }, error => {
      onError(error);
      retry = setTimeout(() => listen(onEvents, onError), 30 * 1000);
    });
  }

  return {
    start: (onEvents, onError) => {
      sdk = loadSdk();
      app = sdk.initializeApp({ projectId }, 'bardboard-events');
      db = sdk.getFirestore(app);
      const emulator = String(env.FIRESTORE_EMULATOR_HOST || '').trim();
      if (emulator) {
        const [host, port] = emulator.split(':');
        sdk.connectFirestoreEmulator(db, host, Number(port));
      }
      listen(onEvents, onError);
    },
    stop: async () => {
      clearTimeout(retry);
      unsubscribe?.();
      if (app) await sdk.deleteApp(app);
    }
  };
}

function loadFirebase() {
  try {
    return { ...require('@firebase/app'), ...require('@firebase/firestore') };
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw new Error('the Firestore source needs the optional packages @firebase/app and @firebase/firestore');
  }
}

module.exports = { createFirestoreSource };

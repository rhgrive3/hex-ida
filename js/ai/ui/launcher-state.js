/* Map session lifecycle events to the launcher's visible activity state. */
export function launcherStateForSessionEvent(eventType, busy) {
  if (eventType === 'turn') return 'running';
  /* A cancel or settle only returns to idle once the session is no longer busy. */
  if (eventType === 'cancel' || eventType === 'settled') return busy ? 'running' : 'idle';
  return null;
}

export default launcherStateForSessionEvent;

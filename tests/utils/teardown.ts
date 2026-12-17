import { deleteDeliveries } from './hooks';
import GitHub from './github';
import API from './api';
import DB from './db';

// NOTE: deletes the tickets this file created, then the runs they leave behind
export async function deleteTickets(): Promise<void> {
  const keys: string[] = API.takeCreatedKeys();

  await API.deleteCreatedTickets();
  await DB.deleteRuns(keys);
}

// NOTE: deletes the tickets and artifacts this file created, then the runs the tickets leave behind
export async function deleteCreated(): Promise<void> {
  const keys: string[] = API.takeCreatedKeys();

  await API.deleteCreated();
  await DB.deleteRuns(keys);
}

// NOTE: after a suite that served the GitHub fake: deletes what it created, then closes and stops
export async function tearDown(): Promise<void> {
  await deleteCreated();
  await deleteDeliveries();
  await DB.close();
  await GitHub.stop();
}

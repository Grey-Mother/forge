import { deleteDeliveries } from './hooks';
import GitHub from './github';
import API from './api';
import DB from './db';

// NOTE: after a suite that served the GitHub fake: deletes what it created, then closes and stops
export async function tearDown(): Promise<void> {
  await API.deleteCreatedTickets();
  await deleteDeliveries();
  await DB.close();
  await GitHub.stop();
}

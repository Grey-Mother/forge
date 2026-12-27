import { ScratchDatabase } from '../utils/migrations';

// NOTE: straight to Postgres, as forge itself never saves such an email
describe('The init migration', function () {
  let scratch: ScratchDatabase;

  beforeAll(async function () {
    scratch = new ScratchDatabase();

    await scratch.create();
    await scratch.migrate('0000_init');
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should refuse an email that is not in lower case, which no sign-in would find', async function () {
    await expect(scratch.insertUser('Maya@example.com')).rejects.toThrow('users_email_lower_check');
    await expect(scratch.insertUser('maya@example.com')).resolves.toBeUndefined();
  });
});

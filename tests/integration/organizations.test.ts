import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import API from '../utils/api';

describe('GET /v1/organizations', function () {
  let headers: Record<string, string>;

  beforeEach(function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
  });

  describe('2xx', function () {
    // NOTE: the local forge has the one App of GITHUB_APP_ID, for GITHUB_ORG (loadEnv.sh)
    it('should list the organizations forge has a GitHub App for, and nothing of the App itself', async function () {
      const { status, data: body } = await API.listOrganizations(headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { data: [{ login: 'grey-mother', name: 'Grey-Mother', default: true }] },
      });
    });
  });

  describe('4xx', function () {
    it('should reject a missing x-request-id with 400', async function () {
      const { [Headers.X_REQUEST_ID]: _missing, ...rest } = headers;

      const { status, data: body } = await API.listOrganizations(rest);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    });
  });
});

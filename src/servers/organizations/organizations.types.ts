import { Organization } from '../../integrations/github/github.types';

// NOTE: the organizations forge has a GitHub App for, ordered by login; not paged, as there are a handful
export interface OrganizationList {
  data: Organization[];
}

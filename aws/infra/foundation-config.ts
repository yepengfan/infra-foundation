import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const FOUNDATION_STACK_NAME = 'InfraFoundation';
export const FOUNDATION_CERTIFICATE_TAG = 'infra-foundation:stack';

export const FOUNDATION_SSM_PARAMETERS = {
  hostedZoneId: '/foundation/hosted-zone-id',
  hostedZoneName: '/foundation/hosted-zone-name',
  wildcardCertArn: '/foundation/wildcard-cert-arn',
} as const;

const domainNameSchema = z
  .string()
  .min(3)
  .max(253)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/u,
    'Must be a lowercase DNS domain name without trailing dot',
  );

const mxRecordSchema = z
  .object({
    priority: z.number().int().min(0).max(65535),
    hostName: domainNameSchema,
  })
  .strict();

export const foundationConfigSchema = z
  .object({
    domainName: domainNameSchema,
    mxRecords: z.array(mxRecordSchema).min(1),
    spfRecord: z.string().startsWith('v=spf1 ').max(255),
    dmarcRecordName: z.string().regex(/^_dmarc$/u),
    dmarcRecord: z.string().startsWith('v=DMARC1;').max(255),
  })
  .strict();

export type FoundationConfig = z.infer<typeof foundationConfigSchema>;

export function loadFoundationConfig(configPath: string): FoundationConfig {
  return foundationConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')));
}

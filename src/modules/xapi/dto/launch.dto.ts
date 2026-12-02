import { IsString, Matches, MaxLength } from 'class-validator';

/** POST learner/xapi/launch/:packageId (0091). */
export class LaunchXapiDto {
  /** This LRS's public URL as the browser reaches it, ending in /api/xapi/. */
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\/[^\s]+\/api\/xapi\/?$/, { message: 'endpoint must be the absolute URL of /api/xapi/' })
  endpoint!: string;
}

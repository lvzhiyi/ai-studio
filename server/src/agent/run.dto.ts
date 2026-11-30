import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { ENGINE_STEPS, EngineStep } from './engine-port';
import { CharacterDto } from '../storyboard/storyboard.dto';

export class CreateRunDto {
  /** 工作台在发请求前生成并保存，未收到响应时可安全重发。 */
  @IsOptional()
  @IsUUID('4')
  requestId?: string;

  @IsString()
  @MinLength(10)
  @MaxLength(3000)
  story!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => CharacterDto)
  characters?: CharacterDto[];

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  title?: string;

  /** 引擎分镜文件名，不含目录。不传时为本次运行分配独立文件。 */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  @Matches(/^(?!.*\.\.)(?!\.)[\p{L}\p{N}_\-.]+$/u)
  file?: string;

  /** 缺省只保存分镜表。images / audio / cast / qa 才会向引擎提交步骤。 */
  @IsOptional()
  @IsIn([...ENGINE_STEPS])
  step?: EngineStep;
}

export class PreviewRunDto {
  @IsOptional()
  @IsUUID('4')
  retryOf?: string;
}

export class RetryRunDto {
  @IsString()
  @MaxLength(30)
  retryOf!: string;
}

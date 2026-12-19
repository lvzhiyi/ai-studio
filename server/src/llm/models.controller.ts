import { Antigravity } from './antigravity';
import { LlmService } from './llm.service';
import { ChatGPT } from './chatgpt';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { managedMode, SessionGuard, type StudioRequest } from '../auth/session';
import { ModelSettings, modelOwner } from './model-settings';

@Controller('api/models')
@UseGuards(SessionGuard)
@Throttle({ default: { limit: 60, ttl: 60_000 } })
export class ModelsController {
  constructor(
    private readonly models: ModelSettings,
    private readonly plans: ChatGPT,
    private readonly llm: LlmService,
    private readonly antigravity: Antigravity,
  ) {}

  @Post('login')
  @Header('Cache-Control', 'no-store')
  login(@Body() body: { id?: string }) {
    return this.plans.login(body?.id);
  }

  @Post('antigravity')
  @Header('Cache-Control', 'no-store')
  async connectAntigravity(@Req() req: StudioRequest, @Body() body: { id?: string }) {
    if (managedMode()) throw new BadRequestException('仅支持本机账号');
    const owner = modelOwner(req.studioUser);
    const catalog = await this.antigravity.catalog();
    this.models.saveAntigravity(catalog, body?.id);
    return this.models.view(owner);
  }

  @Post(':id/:action')
  async action(
    @Req() req: StudioRequest,
    @Param('id') id: string,
    @Param('action') action: string,
    @Body() body: { model?: string },
  ) {
    const owner = modelOwner(req.studioUser);
    if (action === 'test') await this.llm.testProfile(owner, id);
    else {
      if (managedMode()) throw new BadRequestException('仅支持本机账号');
      const isAntigravity = this.models.providerOf(owner, id) === 'antigravity';
      if (action === 'logout' && !isAntigravity) await this.plans.logout(id);
      else if (action === 'refresh') {
        if (isAntigravity) this.models.saveAntigravity(await this.antigravity.catalog(), id);
        else await this.plans.session(id, true);
      } else if (action === 'model' && body?.model) {
        if (isAntigravity) this.models.saveAntigravity(undefined, id, body.model);
        else this.models.savePlan(this.models.registration(id), id, undefined, body.model);
      } else throw new BadRequestException();
    }
    return this.models.view(owner);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  view(@Req() req: StudioRequest) {
    return this.models.view(modelOwner(req.studioUser));
  }

  @Post()
  add(@Req() req: StudioRequest, @Body() body: unknown) {
    return this.models.add(modelOwner(req.studioUser), body);
  }

  @Patch(':id')
  update(@Req() req: StudioRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.models.update(modelOwner(req.studioUser), id, body);
  }

  @Put('active/:kind')
  select(@Req() req: StudioRequest, @Param('kind') kind: string, @Body() body: { id?: unknown }) {
    return this.models.select(modelOwner(req.studioUser), kind, body?.id);
  }

  @Delete(':id')
  remove(@Req() req: StudioRequest, @Param('id') id: string) {
    return this.models.remove(modelOwner(req.studioUser), id);
  }
}

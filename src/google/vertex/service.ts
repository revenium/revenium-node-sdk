import { GoogleGenAI } from "@google/genai";
import { GoogleAuth } from "google-auth-library";
import { loadEnvFiles } from "../../_core/config/loader.js";
import { getConfig, getLogger } from "../../_core/config/manager.js";
import { PROVIDER_LABELS } from "../../_core/constants.js";
import { runWithCallConfig } from "../../_core/config/call-config.js";
import { getErrorMessage, ProviderHttpError } from "../../_core/resilience/error-handler.js";
import {
  enforceCostControls,
  type EnforcementCriteria,
} from "../../_core/enforcement/evaluator.js";
import { sendToRevenium } from "../../_core/metering/api-client.js";
import {
  buildImagePayload,
  buildVideoPayload,
  VideoFailure,
  VideoPayloadExtra,
} from "../../_core/metering/payload-builder.js";
import {
  ImageOperationSubtype,
  VideoOperationSubtype,
} from "../../_core/metering/operation-subtype.js";
import { readPriorityTier } from "../../_core/metering/provider-call-fields.js";
import { ReveniumPayload, UsageMetadata } from "../../_core/types/index.js";
import { printUsageSummary } from "../../_core/prompt/summary-printer.js";
import { withProviderError } from "../../_core/metadata/metadata-builder.js";
import { ensureGoogleConfig } from "../config.js";
import {
  GoogleUsageMetadata,
  IGoogleResponse,
  IGoogleResponseChat,
  IGoogleStreamingResponse,
  IGoogleEmbeddingResponse,
  IGoogleImageResponse,
  IGoogleVideoResponse,
  IImageGenerationRequest,
  IImageEditRequest,
  IImageUpscaleRequest,
  IVideoGenerationRequest,
  IVideoExtendRequest,
  IVideoUpscaleRequest,
} from "../types.js";
import {
  generateTransactionId,
  mapGoogleUsageMetadata,
  mapAspectRatioToResolution,
  buildGoogleEmbeddingResponse,
  buildGoogleEnforcementCriteria,
} from "../utils.js";
import { resolveUpscaleDurationSeconds } from "./video-duration.js";

const MIDDLEWARE_SOURCE = "revenium-google-node";

const RETRYABLE_POLL_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

async function vertexHttpError(label: string, response: Response): Promise<ProviderHttpError> {
  const errorText = await response.text();
  return new ProviderHttpError(`${label}: ${response.status} - ${errorText}`, response.status);
}

const vertexAuthByCredentials = new Map<string, GoogleAuth>();
const vertexClientByTarget = new Map<string, GoogleGenAI>();

function getOrCreate<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const cached = cache.get(key);
  if (cached) return cached;
  const created = create();
  cache.set(key, created);
  return created;
}

function sharedVertexAuth(keyFilename: string | undefined): GoogleAuth {
  return getOrCreate(
    vertexAuthByCredentials,
    keyFilename ?? "",
    () =>
      new GoogleAuth({
        keyFilename,
        scopes: ["https://www.googleapis.com/auth/cloud-platform"],
      }),
  );
}

function sharedVertexClient(
  projectId: string,
  location: string,
  keyFilename: string | undefined,
): GoogleGenAI {
  return getOrCreate(
    vertexClientByTarget,
    `${projectId}|${location}|${keyFilename ?? ""}`,
    () =>
      new GoogleGenAI({
        vertexai: true,
        project: projectId,
        location,
        googleAuthOptions: { keyFilename },
      }),
  );
}

function resolveVertexProjectId(projectId?: string): string {
  const resolved = projectId || process.env.GOOGLE_CLOUD_PROJECT;
  if (!resolved) {
    throw new Error(
      "A Google Cloud project id is required for Vertex AI: pass projectId or set GOOGLE_CLOUD_PROJECT.",
    );
  }
  return resolved;
}

function resolveVertexLocation(location?: string): string {
  const resolved = location || process.env.GOOGLE_CLOUD_LOCATION;
  if (resolved) return resolved;
  getLogger().warn("GOOGLE_CLOUD_LOCATION not set, defaulting to us-central1");
  return "us-central1";
}

type VideoOperationFailure = {
  ok: false;
  operationName?: string;
  error: unknown;
  failure: VideoFailure;
};

type VideoOperationOutcome =
  | { ok: true; operationName?: string; samples: any[] }
  | VideoOperationFailure;

type MeteredVideoExtra = Omit<VideoPayloadExtra, "failure">;

function toMeteredImageResponse(predictions: any[]) {
  return { data: predictions.map((prediction) => ({ revised_prompt: prediction?.prompt })) };
}

function extractVideoSamples(result: any): any[] {
  return result.videos ?? result.generatedSamples ?? result.predictions ?? [];
}

function describeVideoOperationFailure(
  pollData: any,
  result: any,
  samples: any[],
): string | undefined {
  const operationError = pollData.error ?? result.error;
  if (operationError) {
    return typeof operationError.message === "string" && operationError.message.length > 0
      ? operationError.message
      : JSON.stringify(operationError);
  }

  if (samples.length) return undefined;

  const filteredReasons = result.raiMediaFilteredReasons;
  if (filteredReasons?.length) {
    return `Video request blocked by responsible AI filters: ${filteredReasons.join("; ")}`;
  }
  return "Video operation completed without returning a video";
}

function toVideoFiles(samples: any[]): { bytesBase64Encoded: any; mimeType: any }[] {
  return samples.map((sample: any) => ({
    bytesBase64Encoded: sample.bytesBase64Encoded ?? sample.video?.bytesBase64Encoded,
    mimeType: sample.mimeType ?? sample.video?.mimeType ?? "video/mp4",
  }));
}

export class VertexAIService {
  private client: GoogleGenAI;
  private model: string = "gemini-2.0-flash-001";
  private projectId: string;
  private location: string;
  private auth: GoogleAuth;

  constructor(model: string, projectId?: string, location?: string) {
    ensureGoogleConfig();
    loadEnvFiles();
    this.model = model ?? this.model;
    this.projectId = resolveVertexProjectId(projectId);
    this.location = resolveVertexLocation(location);

    const keyFilename = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    this.client = sharedVertexClient(this.projectId, this.location, keyFilename);
    this.auth = sharedVertexAuth(keyFilename);
  }

  private async getAccessToken(): Promise<string> {
    const client = await this.auth.getClient();
    const accessToken = await client.getAccessToken();
    if (!accessToken.token) {
      throw new Error("Failed to obtain access token from Google Auth");
    }
    return accessToken.token;
  }

  private dispatch(
    payload: ReveniumPayload,
    label: string,
    enforcementScope: EnforcementCriteria,
  ): void {
    const logger = getLogger();
    void (async () => {
      try {
        await sendToRevenium(payload, enforcementScope);
      } finally {
        printUsageSummary(payload);
      }
    })().catch((error) =>
      logger.warn(`${label} metering failed`, { error: getErrorMessage(error) }),
    );
  }

  private resolveUsageMetadata(
    usageMetadata: GoogleUsageMetadata | undefined,
    error: unknown,
  ): UsageMetadata | undefined {
    return withProviderError(mapGoogleUsageMetadata(usageMetadata), error);
  }

  private meterImage(
    subtype: ImageOperationSubtype,
    request: any,
    startTime: number,
    predictions: any[],
    usageMetadata: GoogleUsageMetadata | undefined,
    enforcementScope: EnforcementCriteria,
    error?: unknown,
  ): void {
    this.dispatch(
      buildImagePayload(
        subtype,
        toMeteredImageResponse(predictions),
        request,
        startTime,
        Date.now() - startTime,
        PROVIDER_LABELS.GOOGLE,
        "GOOGLE_VERTEX_AI",
        MIDDLEWARE_SOURCE,
        this.resolveUsageMetadata(usageMetadata, error),
        {
          failed: error !== undefined,
          region: this.location,
          priorityTier: readPriorityTier(usageMetadata?.priorityTier),
        },
      ),
      `Image ${subtype}`,
      enforcementScope,
    );
  }

  private meterVideo(
    subtype: VideoOperationSubtype,
    model: string,
    startTime: number,
    extra: MeteredVideoExtra,
    usageMetadata: GoogleUsageMetadata | undefined,
    enforcementScope: EnforcementCriteria,
    failure?: VideoOperationFailure,
  ): void {
    this.dispatch(
      buildVideoPayload(
        subtype,
        { model },
        startTime,
        Date.now() - startTime,
        PROVIDER_LABELS.GOOGLE,
        "GOOGLE_VERTEX_AI",
        MIDDLEWARE_SOURCE,
        this.resolveUsageMetadata(usageMetadata, failure?.error),
        {
          ...extra,
          priorityTier: readPriorityTier(usageMetadata?.priorityTier),
          failure: failure?.failure,
        },
      ),
      `Video ${subtype}`,
      enforcementScope,
    );
  }

  private toGenerationVideoExtra(
    request: IVideoGenerationRequest | IVideoExtendRequest,
    asyncJobId?: string,
  ): MeteredVideoExtra {
    return {
      videoDurationSeconds: request.duration,
      requestedDurationSeconds: request.duration,
      resolution: request.resolution,
      aspectRatio: request.aspectRatio,
      quality: request.quality,
      frameRate: request.frameRate,
      region: this.location,
      asyncJobId,
    };
  }

  private async awaitVideoOperation(params: {
    apiUrl: string;
    requestBody: unknown;
    timeout: number;
    initErrorLabel: string;
    operationLabel: string;
  }): Promise<VideoOperationOutcome> {
    let operationName: string | undefined;

    try {
      const initResponse = await fetch(params.apiUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await this.getAccessToken()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(params.requestBody),
      });

      if (!initResponse.ok) {
        throw await vertexHttpError(params.initErrorLabel, initResponse);
      }

      const initData: any = await initResponse.json();
      operationName = initData.name;
      if (!operationName) throw new Error("No operation name returned from Video API");

      const pollUrl = `https://${this.location}-aiplatform.googleapis.com/v1/${operationName}`;
      const pollStartTime = Date.now();
      let pollDelay = 2000;

      while (Date.now() - pollStartTime < params.timeout) {
        await new Promise((resolve) => setTimeout(resolve, pollDelay));
        pollDelay = Math.min(pollDelay * 1.5, 30000);

        const pollResponse = await fetch(pollUrl, {
          headers: { Authorization: `Bearer ${await this.getAccessToken()}` },
        });
        if (!pollResponse.ok) {
          if (RETRYABLE_POLL_STATUSES.has(pollResponse.status)) continue;
          throw await vertexHttpError(`${params.operationLabel} poll failed`, pollResponse);
        }

        const pollData: any = await pollResponse.json();
        if (!pollData.done) continue;

        const result = pollData.response ?? pollData;
        const samples = extractVideoSamples(result);
        const failureReason = describeVideoOperationFailure(pollData, result, samples);
        if (failureReason) {
          return { ok: false, operationName, error: new Error(failureReason), failure: "FAILED" };
        }

        return { ok: true, operationName, samples };
      }

      return {
        ok: false,
        operationName,
        error: new Error(`${params.operationLabel} timed out after ${params.timeout}ms`),
        failure: "PARTIAL_TIMEOUT",
      };
    } catch (error) {
      return { ok: false, operationName, error, failure: operationName ? "UNCONFIRMED" : "FAILED" };
    }
  }

  private buildResponseObject(response: any): IGoogleResponse {
    return {
      responseId: generateTransactionId(),
      text: response.text ?? response.candidates?.[0]?.content?.parts?.[0]?.text ?? "",
      modelVersion: this.model,
      usageMetadata: {
        promptTokenCount: response.usageMetadata?.promptTokenCount ?? 0,
        candidatesTokenCount: response.usageMetadata?.candidatesTokenCount ?? 0,
        totalTokenCount: response.usageMetadata?.totalTokenCount ?? 0,
        promptTokensDetails: [],
        thoughtsTokenCount: response.usageMetadata?.thoughtsTokenCount ?? 0,
      },
    };
  }

  public createChat = async (
    prompts: string[],
    usageMetadata?: GoogleUsageMetadata,
  ): Promise<IGoogleResponseChat> =>
    runWithCallConfig(getConfig(), async () => {
      const chat = this.client.chats.create({ model: this.model, usageMetadata });
      const responses: IGoogleResponse[] = [];

      for (const prompt of prompts) {
        responses.push(this.buildResponseObject(await chat.sendMessage({ message: prompt })));
      }

      const histories: string[] = [];
      const history = chat.getHistory();
      for (const item of history) {
        histories.push(item?.parts?.[0]?.text ?? "");
      }

      return { histories, responses };
    });

  public createStreaming = async (
    prompts: string[],
    usageMetadata?: GoogleUsageMetadata,
  ): Promise<IGoogleStreamingResponse> =>
    runWithCallConfig(getConfig(), async () => ({
      stream: await this.client.models.generateContentStream({
        model: this.model,
        contents: prompts.join("\n"),
        usageMetadata,
      }),
      length: prompts.length,
      isStreaming: true,
    }));

  public createEmbedding = async (
    input: string,
    usageMetadata?: GoogleUsageMetadata,
  ): Promise<IGoogleEmbeddingResponse> =>
    runWithCallConfig(getConfig(), async () =>
      buildGoogleEmbeddingResponse(
        await this.client.models.embedContent({
          model: this.model,
          contents: input,
          usageMetadata,
        }),
      ),
    );

  public generateImage = async (
    request: IImageGenerationRequest,
    usageMetadata?: GoogleUsageMetadata,
  ): Promise<IGoogleImageResponse> =>
    runWithCallConfig(getConfig(), async () => {
      const enforcementScope = buildGoogleEnforcementCriteria(request.model, usageMetadata);
      await enforceCostControls(enforcementScope);
      const startTime = Date.now();
      const transactionId = generateTransactionId();

      const apiUrl = `https://${this.location}-aiplatform.googleapis.com/v1/projects/${this.projectId}/locations/${this.location}/publishers/google/models/${request.model}:predict`;

      const requestBody = {
        instances: [{ prompt: request.prompt }],
        parameters: {
          sampleCount: request.numberOfImages || 1,
          aspectRatio: request.aspectRatio,
          negativePrompt: request.negativePrompt,
          personGeneration: request.personGeneration,
          addWatermark: request.addWatermark,
          outputOptions: request.outputOptions,
          safetyFilterLevel: request.safetySettings,
        },
      };

      const imageRequest = {
        n: request.numberOfImages || 1,
        model: request.model,
        size: mapAspectRatioToResolution(request.aspectRatio),
        quality: "standard",
      };

      let data: any;
      try {
        const token = await this.getAccessToken();
        const response = await fetch(apiUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(requestBody),
        });

        if (!response.ok) {
          throw await vertexHttpError("Vertex AI Image API error", response);
        }

        data = await response.json();
      } catch (error) {
        this.meterImage(
          "generation",
          imageRequest,
          startTime,
          [],
          usageMetadata,
          enforcementScope,
          error,
        );
        throw error;
      }

      this.meterImage(
        "generation",
        imageRequest,
        startTime,
        data.predictions || [],
        usageMetadata,
        enforcementScope,
      );

      const images = (data.predictions || []).map((p: any) => ({
        bytesBase64Encoded: p.bytesBase64Encoded,
        mimeType: p.mimeType || "image/png",
      }));

      return {
        response: { images, modelVersion: request.model },
        transactionId,
        model: request.model,
        operationSubtype: "generation",
        metadata: {
          numberOfImages: request.numberOfImages || 1,
          aspectRatio: request.aspectRatio,
          region: this.location,
        },
      };
    });

  public editImage = async (
    request: IImageEditRequest,
    usageMetadata?: GoogleUsageMetadata,
  ): Promise<IGoogleImageResponse> =>
    runWithCallConfig(getConfig(), async () => {
      const enforcementScope = buildGoogleEnforcementCriteria(request.model, usageMetadata);
      await enforceCostControls(enforcementScope);
      const startTime = Date.now();
      const transactionId = generateTransactionId();

      const apiUrl = `https://${this.location}-aiplatform.googleapis.com/v1/projects/${this.projectId}/locations/${this.location}/publishers/google/models/${request.model}:predict`;

      const instance: any = {
        prompt: request.prompt,
        image: { bytesBase64Encoded: request.referenceImage },
      };
      if (request.mask) instance.mask = { image: { bytesBase64Encoded: request.mask } };

      const requestBody = {
        instances: [instance],
        parameters: {
          sampleCount: request.numberOfImages || 1,
          editMode: request.editMode,
          negativePrompt: request.negativePrompt,
        },
      };

      const imageRequest = {
        n: request.numberOfImages || 1,
        model: request.model,
        quality: "standard",
      };

      let data: any;
      try {
        const token = await this.getAccessToken();
        const response = await fetch(apiUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(requestBody),
        });

        if (!response.ok) {
          throw await vertexHttpError("Vertex AI Image Edit API error", response);
        }

        data = await response.json();
      } catch (error) {
        this.meterImage(
          "edit",
          imageRequest,
          startTime,
          [],
          usageMetadata,
          enforcementScope,
          error,
        );
        throw error;
      }

      this.meterImage(
        "edit",
        imageRequest,
        startTime,
        data.predictions || [],
        usageMetadata,
        enforcementScope,
      );

      const images = (data.predictions || []).map((p: any) => ({
        bytesBase64Encoded: p.bytesBase64Encoded,
        mimeType: p.mimeType || "image/png",
      }));

      return {
        response: { images, modelVersion: request.model },
        transactionId,
        model: request.model,
        operationSubtype: "edit",
        metadata: { numberOfImages: request.numberOfImages || 1, region: this.location },
      };
    });

  public upscaleImage = async (
    request: IImageUpscaleRequest,
    usageMetadata?: GoogleUsageMetadata,
  ): Promise<IGoogleImageResponse> =>
    runWithCallConfig(getConfig(), async () => {
      const enforcementScope = buildGoogleEnforcementCriteria(request.model, usageMetadata);
      await enforceCostControls(enforcementScope);
      const startTime = Date.now();
      const transactionId = generateTransactionId();

      const apiUrl = `https://${this.location}-aiplatform.googleapis.com/v1/projects/${this.projectId}/locations/${this.location}/publishers/google/models/${request.model}:predict`;

      const requestBody = {
        instances: [{ image: { bytesBase64Encoded: request.image } }],
        parameters: {
          upscaleConfig: { upscaleFactor: request.upscaleFactor || "x2" },
          outputOptions: request.outputOptions,
        },
      };

      const imageRequest = { n: 1, model: request.model, quality: "standard" };

      let data: any;
      try {
        const token = await this.getAccessToken();
        const response = await fetch(apiUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(requestBody),
        });

        if (!response.ok) {
          throw await vertexHttpError("Vertex AI Image Upscale API error", response);
        }

        data = await response.json();
      } catch (error) {
        this.meterImage(
          "upscale",
          imageRequest,
          startTime,
          [],
          usageMetadata,
          enforcementScope,
          error,
        );
        throw error;
      }

      this.meterImage(
        "upscale",
        imageRequest,
        startTime,
        data.predictions || [],
        usageMetadata,
        enforcementScope,
      );

      const images = (data.predictions || []).map((p: any) => ({
        bytesBase64Encoded: p.bytesBase64Encoded,
        mimeType: p.mimeType || "image/png",
      }));

      return {
        response: { images, modelVersion: request.model },
        transactionId,
        model: request.model,
        operationSubtype: "upscale",
        metadata: { region: this.location },
      };
    });

  public generateVideo = async (
    request: IVideoGenerationRequest,
    usageMetadata?: GoogleUsageMetadata,
  ): Promise<IGoogleVideoResponse> =>
    runWithCallConfig(getConfig(), async () => {
      const enforcementScope = buildGoogleEnforcementCriteria(request.model, usageMetadata);
      await enforceCostControls(enforcementScope);
      const startTime = Date.now();
      const transactionId = generateTransactionId();
      const timeout = Math.min(request.timeout || 300000, 3600000);

      const apiUrl = `https://${this.location}-aiplatform.googleapis.com/v1/projects/${this.projectId}/locations/${this.location}/publishers/google/models/${request.model}:predictLongRunning`;

      const instance: any = { prompt: request.prompt };
      if (request.referenceImage) instance.image = { bytesBase64Encoded: request.referenceImage };

      const requestBody = {
        instances: [instance],
        parameters: {
          aspectRatio: request.aspectRatio,
          durationSeconds: request.duration,
          resolution: request.resolution,
        },
      };

      const operation = await this.awaitVideoOperation({
        apiUrl,
        requestBody,
        timeout,
        initErrorLabel: "Vertex AI Video API error",
        operationLabel: "Video generation",
      });

      const videoExtra = this.toGenerationVideoExtra(request, operation.operationName);

      if (!operation.ok) {
        this.meterVideo(
          "generation",
          request.model,
          startTime,
          videoExtra,
          usageMetadata,
          enforcementScope,
          operation,
        );
        throw operation.error;
      }

      this.meterVideo(
        "generation",
        request.model,
        startTime,
        videoExtra,
        usageMetadata,
        enforcementScope,
      );

      const videos = toVideoFiles(operation.samples);

      return {
        response: { videos, modelVersion: request.model, operationId: operation.operationName },
        transactionId,
        model: request.model,
        operationSubtype: "generation",
        metadata: {
          duration: request.duration,
          aspectRatio: request.aspectRatio,
          resolution: request.resolution,
          frameRate: request.frameRate,
          quality: request.quality,
          region: this.location,
          asyncJobId: operation.operationName,
        },
      };
    });

  public extendVideo = async (
    request: IVideoExtendRequest,
    usageMetadata?: GoogleUsageMetadata,
  ): Promise<IGoogleVideoResponse> =>
    runWithCallConfig(getConfig(), async () => {
      const enforcementScope = buildGoogleEnforcementCriteria(request.model, usageMetadata);
      await enforceCostControls(enforcementScope);
      const startTime = Date.now();
      const transactionId = generateTransactionId();
      const timeout = Math.min(request.timeout || 300000, 3600000);

      const apiUrl = `https://${this.location}-aiplatform.googleapis.com/v1/projects/${this.projectId}/locations/${this.location}/publishers/google/models/${request.model}:predictLongRunning`;

      const requestBody = {
        instances: [
          {
            prompt: request.prompt,
            video: { bytesBase64Encoded: request.referenceVideo },
          },
        ],
        parameters: {
          aspectRatio: request.aspectRatio,
          durationSeconds: request.duration,
          resolution: request.resolution,
        },
      };

      const operation = await this.awaitVideoOperation({
        apiUrl,
        requestBody,
        timeout,
        initErrorLabel: "Vertex AI Video Extend API error",
        operationLabel: "Video extension",
      });

      const videoExtra = this.toGenerationVideoExtra(request, operation.operationName);

      if (!operation.ok) {
        this.meterVideo(
          "extend",
          request.model,
          startTime,
          videoExtra,
          usageMetadata,
          enforcementScope,
          operation,
        );
        throw operation.error;
      }

      this.meterVideo(
        "extend",
        request.model,
        startTime,
        videoExtra,
        usageMetadata,
        enforcementScope,
      );

      const videos = toVideoFiles(operation.samples);

      return {
        response: { videos, modelVersion: request.model, operationId: operation.operationName },
        transactionId,
        model: request.model,
        operationSubtype: "extend",
        metadata: {
          duration: request.duration,
          aspectRatio: request.aspectRatio,
          resolution: request.resolution,
          frameRate: request.frameRate,
          quality: request.quality,
          region: this.location,
          asyncJobId: operation.operationName,
        },
      };
    });

  public upscaleVideo = async (
    request: IVideoUpscaleRequest,
    usageMetadata?: GoogleUsageMetadata,
  ): Promise<IGoogleVideoResponse> =>
    runWithCallConfig(getConfig(), async () => {
      const enforcementScope = buildGoogleEnforcementCriteria(request.model, usageMetadata);
      await enforceCostControls(enforcementScope);
      const startTime = Date.now();
      const transactionId = generateTransactionId();
      const timeout = Math.min(request.timeout || 300000, 3600000);

      const apiUrl = `https://${this.location}-aiplatform.googleapis.com/v1/projects/${this.projectId}/locations/${this.location}/publishers/google/models/${request.model}:predictLongRunning`;

      const requestBody = {
        instances: [{ video: { bytesBase64Encoded: request.referenceVideo } }],
        parameters: { resolution: request.resolution },
      };

      const operation = await this.awaitVideoOperation({
        apiUrl,
        requestBody,
        timeout,
        initErrorLabel: "Vertex AI Video Upscale API error",
        operationLabel: "Video upscale",
      });

      const videoDurationSeconds = operation.ok
        ? resolveUpscaleDurationSeconds(request)
        : undefined;
      const videoExtra = {
        videoDurationSeconds,
        resolution: request.resolution,
        region: this.location,
        asyncJobId: operation.operationName,
      };

      if (!operation.ok) {
        this.meterVideo(
          "upscale",
          request.model,
          startTime,
          videoExtra,
          usageMetadata,
          enforcementScope,
          operation,
        );
        throw operation.error;
      }

      this.meterVideo(
        "upscale",
        request.model,
        startTime,
        videoExtra,
        usageMetadata,
        enforcementScope,
      );

      const videos = toVideoFiles(operation.samples);

      return {
        response: { videos, modelVersion: request.model, operationId: operation.operationName },
        transactionId,
        model: request.model,
        operationSubtype: "upscale",
        metadata: {
          duration: videoDurationSeconds,
          resolution: request.resolution,
          region: this.location,
          asyncJobId: operation.operationName,
        },
      };
    });
}

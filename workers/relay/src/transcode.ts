import {
  appendDocTabOverlay,
  scaleZplDpi,
  type DocTabOverlay,
  type DocumentSource,
  type PrinterCapabilities,
  type TranscodeSummary,
} from "@spoolgrid/protocol";

export interface TranscodeOptions {
  autoTranscode: boolean;
  docTabOverlay?: DocTabOverlay;
  /**
   * The payload lives in R2 (too large to inline), so text rewrites cannot be
   * applied here. Skipped rewrites are recorded honestly in the summary.
   */
  payloadExternal?: boolean;
}

export interface TranscodeInstructions {
  crop_to_4x6?: boolean;
  rasterize_zpl_threshold?: boolean;
  target_dpi?: number;
}

export interface TranscodeResult {
  format: TranscodeSummary["output_format"];
  payloadText?: string;
  payloadBase64?: string;
  transcodeInstructions?: TranscodeInstructions;
  summary: TranscodeSummary;
}

/** The source document cannot be printed on the target printer's protocol. */
export class TranscodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscodeError";
  }
}

/**
 * Pure, deterministic mapping of a source document onto what a specific
 * printer can physically print. No I/O, no clocks, no randomness.
 */
export function transcodeDocumentForPrinter(
  source: DocumentSource,
  printer: { capabilities: PrinterCapabilities },
  options: TranscodeOptions,
): TranscodeResult {
  const { protocol, dpi: targetDpi } = printer.capabilities;
  const external = options.payloadExternal === true;
  const operations: string[] = [];
  const record = (operation: string): boolean => {
    operations.push(external ? `skipped_${operation}_blob_payload` : operation);
    return !external;
  };
  const summarize = (
    format: TranscodeSummary["output_format"],
    sourceDpi?: number,
  ): TranscodeSummary => ({
    applied: operations.some((op) => !op.startsWith("skipped_")),
    operations,
    output_format: format,
    source_dpi: sourceDpi,
    target_dpi: targetDpi,
  });

  switch (source.type) {
    case "raw_zpl": {
      let zpl = source.data;

      if (protocol === "zpl") {
        if (
          options.autoTranscode &&
          source.source_dpi !== targetDpi &&
          (targetDpi === 203 || targetDpi === 300)
        ) {
          if (record(`scale_${source.source_dpi}_to_${targetDpi}_dpi`)) {
            zpl = scaleZplDpi(zpl, source.source_dpi, targetDpi);
          }
        }
        if (options.docTabOverlay && record("append_doc_tab_overlay")) {
          zpl = appendDocTabOverlay(
            zpl,
            options.docTabOverlay.lines,
            targetDpi as 203 | 300,
            options.docTabOverlay.label_height_inches,
          );
        }
        return {
          format: "zpl",
          payloadText: external ? undefined : zpl,
          summary: summarize("zpl", source.source_dpi),
        };
      }

      if (protocol === "raster_thermal") {
        // The ZPL stays in its source coordinate space; the agent rasterizes
        // it and resamples to the printer's native DPI.
        if (options.docTabOverlay && record("append_doc_tab_overlay")) {
          zpl = appendDocTabOverlay(
            zpl,
            options.docTabOverlay.lines,
            source.source_dpi,
            options.docTabOverlay.label_height_inches,
          );
        }
        operations.push(`zpl_to_thresholded_raster_${targetDpi}dpi`);
        return {
          format: "raster_instructions",
          payloadText: external ? undefined : zpl,
          transcodeInstructions: {
            rasterize_zpl_threshold: true,
            target_dpi: targetDpi,
          },
          summary: summarize("raster_instructions", source.source_dpi),
        };
      }

      throw new TranscodeError(
        `raw_zpl cannot be printed on a ${protocol} printer`,
      );
    }

    case "pdf_base64":
    case "pdf_url": {
      if (protocol === "escpos" || protocol === "tspl") {
        throw new TranscodeError(`PDF cannot be printed on a ${protocol} printer`);
      }
      let transcodeInstructions: TranscodeInstructions | undefined;
      if (
        (protocol === "zpl" || protocol === "raster_thermal") &&
        source.page_size !== "4x6" &&
        options.autoTranscode
      ) {
        transcodeInstructions = { crop_to_4x6: true, target_dpi: targetDpi };
        operations.push(`crop_pdf_${source.page_size}_to_4x6`);
      }
      return {
        format: "pdf",
        payloadBase64:
          source.type === "pdf_base64" && !external ? source.data : undefined,
        transcodeInstructions,
        summary: summarize("pdf"),
      };
    }

    case "raw_escpos": {
      if (protocol !== "escpos") {
        throw new TranscodeError(
          `raw_escpos cannot be printed on a ${protocol} printer`,
        );
      }
      return {
        format: "escpos",
        payloadBase64: external ? undefined : source.data_base64,
        summary: summarize("escpos"),
      };
    }
  }
}

import { useEffect, useRef, useState } from "react";
import type { PrinterRecord } from "@spoolgrid/protocol";
import { FileText, Printer, Upload } from "lucide-react";
import type { OperatorActions } from "../hooks/useOperatorActions";
import { formatBytes, printerDisplayName, stationLabel } from "../lib/format";
import { Dialog } from "./Dialog";
import { Button, Label, cx, inputClass } from "./ui";

const MAX_FILE_BYTES = 15 * 1024 * 1024;

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read file."));
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function isZplFile(file: File): boolean {
  return /\.(zpl|txt)$/i.test(file.name);
}

/** Calm drag-and-drop modal to print any real PDF or ZPL file directly to a connected printer. */
export function PrintFileModal({
  open,
  onClose,
  printers,
  defaultPrinterId,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  printers: PrinterRecord[];
  defaultPrinterId?: string | null;
  actions: OperatorActions;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [printerId, setPrinterId] = useState<string>("");
  const [copies, setCopies] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setFile(null);
    setCopies(1);
    setError(null);
    const chosen =
      (defaultPrinterId && printers.find((p) => p.printer_id === defaultPrinterId)?.printer_id) ??
      printers.find((p) => p.telemetry.status === "online")?.printer_id ??
      printers[0]?.printer_id ??
      "";
    setPrinterId(chosen);
  }, [open, defaultPrinterId, printers]);

  const pickFile = (next: File | null | undefined) => {
    setError(null);
    if (!next) return;
    if (!/\.(pdf|zpl|txt)$/i.test(next.name) && next.type !== "application/pdf") {
      setError("Choose a .pdf or .zpl file.");
      return;
    }
    if (next.size > MAX_FILE_BYTES) {
      setError(`File is too large (${formatBytes(next.size)}). Max supported size is 15 MiB.`);
      return;
    }
    setFile(next);
    // Smart printer default: pick a ZPL printer for .zpl, or a PDF printer for .pdf.
    if (!defaultPrinterId) {
      const zpl = isZplFile(next);
      const preferred = printers.find((p) => (zpl ? p.capabilities.protocol === "zpl" : p.capabilities.protocol === "pdf_laser"));
      if (preferred) setPrinterId(preferred.printer_id);
    }
  };

  const selectedPrinter = printers.find((p) => p.printer_id === printerId) ?? printers[0];

  const handlePrint = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file || !selectedPrinter) return;
    setError(null);
    setSubmitting(true);
    try {
      if (isZplFile(file)) {
        const zpl = await file.text();
        if (!zpl.includes("^XA")) {
          setError("This text file doesn't look like valid ZPL (missing ^XA start command).");
          setSubmitting(false);
          return;
        }
        actions.printFile({
          kind: "zpl",
          content: zpl,
          fileName: file.name,
          printer: selectedPrinter,
          copies,
        });
      } else {
        const base64 = await readAsBase64(file);
        actions.printFile({
          kind: "pdf",
          content: base64,
          fileName: file.name,
          printer: selectedPrinter,
          copies,
        });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read file.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Print a file"
      subtitle="Drop a PDF document or ZPL label file to send it straight to a connected printer."
      className="max-w-[520px]"
      footer={
        <>
          <span className="text-xs text-muted">Payloads are erased automatically once printed.</span>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={<Printer className="size-3.5" aria-hidden />}
              loading={submitting}
              disabled={!file || !selectedPrinter}
              onClick={() => void handlePrint({ preventDefault() {} } as React.FormEvent)}
            >
              Print now
            </Button>
          </div>
        </>
      }
    >
      <form className="space-y-4" onSubmit={(e) => void handlePrint(e)}>
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            pickFile(e.dataTransfer.files?.[0]);
          }}
          onClick={() => inputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          className={cx(
            "flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed px-6 py-8 text-center transition-colors",
            dragging ? "border-brand bg-brand-soft/60" : file ? "border-line-strong bg-tint/60" : "border-line-strong bg-canvas hover:border-brand/60 hover:bg-tint/50",
          )}
        >
          <input
            ref={inputRef}
            type="file"
            accept=".pdf,.zpl,.txt,application/pdf"
            className="hidden"
            onChange={(e) => pickFile(e.target.files?.[0])}
          />
          {file ? (
            <>
              <div className="flex size-10 items-center justify-center rounded-lg border border-line bg-surface text-brand">
                <FileText className="size-5" aria-hidden />
              </div>
              <div className="mt-3 text-sm font-medium text-ink">{file.name}</div>
              <div className="num mt-0.5 text-xs text-muted">
                {formatBytes(file.size)} · {isZplFile(file) ? "ZPL label" : "PDF document"} · click to change
              </div>
            </>
          ) : (
            <>
              <div className="flex size-10 items-center justify-center rounded-lg border border-line bg-surface text-muted">
                <Upload className="size-5" aria-hidden />
              </div>
              <div className="mt-3 text-sm font-medium text-ink">Drop a PDF or ZPL file here</div>
              <div className="mt-0.5 text-xs text-muted">or click to browse · up to 15 MiB</div>
            </>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_96px]">
          <div>
            <Label htmlFor="print-file-printer">Printer</Label>
            <select
              id="print-file-printer"
              value={printerId}
              onChange={(e) => setPrinterId(e.target.value)}
              disabled={printers.length === 0}
              className={cx(inputClass, "mt-1")}
            >
              {printers.map((p) => (
                <option key={p.printer_id} value={p.printer_id}>
                  {printerDisplayName(p.name)} · {stationLabel(p.station_id)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <Label htmlFor="print-file-copies">Copies</Label>
            <input
              id="print-file-copies"
              type="number"
              min={1}
              max={20}
              value={copies}
              onChange={(e) => setCopies(Math.max(1, Math.min(20, Number.parseInt(e.target.value, 10) || 1)))}
              className={cx(inputClass, "num mt-1")}
            />
          </div>
        </div>

        {error && (
          <div role="alert" className="rounded-md bg-bad-soft px-3 py-2 text-xs font-medium text-bad-ink">
            {error}
          </div>
        )}
      </form>
    </Dialog>
  );
}

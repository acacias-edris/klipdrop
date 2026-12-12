import * as Select from "@radix-ui/react-select";
import { Check, ChevronDown } from "lucide-react";
import type { PeerDevice } from "@klipdrop/ui";

export interface TargetDeviceSelectProps {
  devices: PeerDevice[];
  value: string;
  onValueChange: (deviceId: string) => void;
}

export function TargetDeviceSelect({
  devices,
  value,
  onValueChange,
}: TargetDeviceSelectProps) {
  if (devices.length === 0) {
    return (
      <span className="text-[12px] text-[var(--text-secondary)]">
        No target devices
      </span>
    );
  }

  return (
    <div className="flex min-w-0 select-none items-center gap-2">
      <span className="shrink-0 text-[12px] text-[var(--text-secondary)]">Target:</span>
      <Select.Root value={value} onValueChange={onValueChange}>
        <Select.Trigger
          aria-label="Select target device"
          className="kd-focus-ring inline-flex h-8 min-w-0 max-w-[175px] cursor-pointer items-center justify-between gap-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] sm:max-w-[240px] max-md:h-11"
        >
          <span className="min-w-0 truncate">
            <Select.Value placeholder="Choose device" />
          </span>
          <Select.Icon className="shrink-0">
            <ChevronDown
              className="h-3.5 w-3.5 text-[var(--text-secondary)]"
              strokeWidth={1.75}
              aria-hidden="true"
            />
          </Select.Icon>
        </Select.Trigger>

        <Select.Portal>
          <Select.Content
            position="popper"
            sideOffset={6}
            className="kd-shadow-floating z-50 min-w-[180px] overflow-hidden rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 select-none"
          >
            <Select.Viewport>
              {devices.map((device) => (
                <Select.Item
                  key={device.id}
                  value={device.id}
                  className="relative flex cursor-pointer items-center justify-between gap-3 rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] outline-none kd-transition data-[highlighted]:bg-[var(--bg-surface)] max-md:min-h-[44px]"
                >
                  <Select.ItemText>{device.name}</Select.ItemText>
                  <Select.ItemIndicator>
                    <Check
                      className="h-3.5 w-3.5 text-[var(--status-lan)]"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  </Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.Viewport>
          </Select.Content>
        </Select.Portal>
      </Select.Root>
    </div>
  );
}

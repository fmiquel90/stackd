import { ApiError } from "@/api/client";
import { TypeToConfirm } from "./TypeToConfirm";

export default { title: "Identity / TypeToConfirm" };

const noop = () => {};

export const FourEyesApply = () => (
  <div className="w-fit border border-control bg-raised p-3">
    <TypeToConfirm
      name="demo-network/prod"
      verb="apply"
      because={["tier prod"]}
      counts={{ add: 4, change: 0, destroy: 1 }}
      destroyed={["terraform_data.nat_gateway"]}
      replaced={[]}
      cascade={[
        {
          label: "demo-app/prod",
          likelihood: "plans_if_outputs_change",
          outputs: ["network_name"],
          mock: true,
        },
      ]}
      onConfirm={noop}
      onCancel={noop}
    />
  </div>
);

export const DestroyLongList = () => (
  <div className="w-fit border border-control bg-raised p-3">
    <TypeToConfirm
      name="demo-network/staging"
      verb="destroy"
      because={["destroy run"]}
      counts={{ add: 0, change: 0, destroy: 40 }}
      destroyed={Array.from({ length: 40 }, (_, i) => `aws_subnet.private[${i}]`)}
      replaced={["aws_instance.web"]}
      cascade={[]}
      onConfirm={noop}
      onCancel={noop}
    />
  </div>
);

export const Submitting = () => (
  <div className="w-fit border border-control bg-raised p-3">
    <TypeToConfirm
      name="demo-network/prod"
      verb="apply"
      because={["protected"]}
      counts={{ add: 1, change: 0, destroy: 0 }}
      destroyed={[]}
      replaced={[]}
      cascade={[]}
      pending
      onConfirm={noop}
      onCancel={noop}
    />
  </div>
);

export const StalePlanAndHeldDownstream = () => (
  <div className="w-fit border border-control bg-raised p-3">
    <TypeToConfirm
      name="demo-network/prod"
      verb="apply"
      because={["tier prod", "protected"]}
      counts={{ add: 1, change: 0, destroy: 0 }}
      destroyed={[]}
      replaced={[]}
      staleNote={
        <>
          Applies <span className="font-data">c9ce7f8</span> — the branch is now at{" "}
          <span className="font-data">b9022e3</span> (1 commit ahead).
        </>
      }
      cascade={[
        {
          label: "demo-app/prod",
          likelihood: "will_plan",
          heldBy: { runId: "0193f1aa-0000-7000-8000-00003de55d2a", mocked: true },
        },
      ]}
      onConfirm={noop}
      onCancel={noop}
    />
  </div>
);

export const PlanUnavailableAndRefused = () => (
  <div className="w-fit border border-control bg-raised p-3">
    <TypeToConfirm
      name="demo-network/prod"
      verb="apply"
      because={["tier prod", "the plan could not be displayed"]}
      counts={{ add: 1, change: 0, destroy: 0 }}
      destroyed={[]}
      replaced={[]}
      cascade={[]}
      planUnavailable
      error={new ApiError(409, "Conflict", "The run is no longer unconfirmed.")}
      onConfirm={noop}
      onCancel={noop}
    />
  </div>
);

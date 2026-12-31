import mongoose, { model } from "mongoose";
import { TProjectType } from "./project.type";

const ProjectSchema = new mongoose.Schema<TProjectType>(
  {
    project_id: {
      type: String,
      required: true,
      unique: true,
    },
    user_id: {
      type: String,
      required: true,
    },
    org_id: {
      type: String,
      required: true,
    },
    project_name: {
      type: String,
      required: true,
    },
    project_image: {
      type: String,
    },
    branch: {
      type: String,
      required: true,
    },
    provider: {
      type: String,
      required: true,
    },
    repository: {
      type: String,
      required: true,
    },
    repository_id: {
      type: String,
      required: false,
    },
    visibility: {
      type: String,
      enum: ["public", "private"],
      default: "public",
    },
    status: {
      type: String,
      enum: ["active", "archived"],
      default: "active",
    },
    generator: {
      type: String,
      required: false,
    },
    site_url: {
      type: String,
      required: false,
    },
  },
  {
    timestamps: true,
  },
);

ProjectSchema.index({ org_id: 1 });
ProjectSchema.index({ user_id: 1 });

export const Project = model<TProjectType>("project", ProjectSchema);

using System;
using System.Collections.Generic;
using TaleWorlds.Library;

namespace BannerlordEditorBridge
{
    public class Vec3Dto
    {
        public float x { get; set; }
        public float y { get; set; }
        public float z { get; set; }

        public Vec3Dto() { }

        public Vec3Dto(float x, float y, float z)
        {
            this.x = x;
            this.y = y;
            this.z = z;
        }

        public static Vec3Dto FromVec3(Vec3 v)
        {
            return new Vec3Dto(
                (float)Math.Round(v.x, 5),
                (float)Math.Round(v.y, 5),
                (float)Math.Round(v.z, 5)
            );
        }

        public Vec3 ToVec3()
        {
            return new Vec3(x, y, z, -1f);
        }
    }

    public class TransformDto
    {
        public Vec3Dto position { get; set; }
        public Vec3Dto rotationEuler { get; set; }
        public Vec3Dto rotationDegrees { get; set; }
        public Vec3Dto scale { get; set; }

        public static TransformDto FromMatrixFrame(MatrixFrame frame)
        {
            Vec3 scaleVec = frame.rotation.GetScaleVector();
            Mat3 unitRot = frame.rotation;
            if (scaleVec.x > 1e-6f && scaleVec.y > 1e-6f && scaleVec.z > 1e-6f)
            {
                unitRot.Orthonormalize();
            }
            Vec3 eulerRad = unitRot.GetEulerAngles();
            const float Rad2Deg = 57.2957795f;
            Vec3 eulerDeg = new Vec3(eulerRad.x * Rad2Deg, eulerRad.y * Rad2Deg, eulerRad.z * Rad2Deg, -1f);

            return new TransformDto
            {
                position = Vec3Dto.FromVec3(frame.origin),
                rotationEuler = Vec3Dto.FromVec3(eulerRad),
                rotationDegrees = Vec3Dto.FromVec3(eulerDeg),
                scale = Vec3Dto.FromVec3(scaleVec)
            };
        }
    }

    public class ScriptFieldDto
    {
        public string name { get; set; }
        public string type { get; set; }
        public object value { get; set; }
        public bool writable { get; set; }
    }

    public class ScriptComponentDto
    {
        public string name { get; set; }
        public string fullTypeName { get; set; }
        public List<ScriptFieldDto> fields { get; set; } = new List<ScriptFieldDto>();
    }

    public class EntitySummaryDto
    {
        public string guid { get; set; }
        public string pointer { get; set; }
        public string name { get; set; }
        public string prefabName { get; set; }
        public string oldPrefabName { get; set; }
        public string parentPointer { get; set; }
        public string parentName { get; set; }
        public int childCount { get; set; }
        public bool visible { get; set; }
        public bool selected { get; set; }
        public string[] tags { get; set; }
        public List<string> scripts { get; set; } = new List<string>();
        public Vec3Dto globalPosition { get; set; }
        public Vec3Dto localPosition { get; set; }
        public List<EntitySummaryDto> children { get; set; }
    }

    public class EntityDetailDto : EntitySummaryDto
    {
        public TransformDto globalTransform { get; set; }
        public TransformDto localTransform { get; set; }
        public Vec3Dto globalBoxMin { get; set; }
        public Vec3Dto globalBoxMax { get; set; }
        public int multiMeshCount { get; set; }
        public List<string> metaMeshes { get; set; } = new List<string>();
        public List<ScriptComponentDto> scriptDetails { get; set; } = new List<ScriptComponentDto>();
    }

    public class BridgeResponse
    {
        public bool ok { get; set; }
        public object data { get; set; }
        public string error { get; set; }
        public string errorCode { get; set; }

        public static BridgeResponse Success(object data)
        {
            return new BridgeResponse { ok = true, data = data };
        }

        public static BridgeResponse Fail(string message, string code = "ERROR")
        {
            return new BridgeResponse { ok = false, error = message, errorCode = code };
        }
    }
}
